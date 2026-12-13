
// UPC Comparison Check
// Vercel serverless API: /api/compare
//
// Extracts UPC/EAN/GTIN only from:
// 1. Schema.org Product JSON-LD fields.
// 2. GTIN fields inside Schema.org Product microdata.
//
// Does NOT scan general page text, reviews, recommendations,
// unrelated products, tracking scripts, or sample barcode values.

const MAX_BYTES = 3000000;
const TIMEOUT_MS = 10000;

const USER_AGENT =
  "Mozilla/5.0 (compatible; UPCComparisonCheck/2.0)";

const GTIN_FIELDS = new Set([
  "gtin",
  "gtin8",
  "gtin12",
  "gtin13",
  "gtin14"
]);

function send(res, status, data) {
  return res
    .status(status)
    .setHeader("Content-Type", "application/json; charset=utf-8")
    .send(JSON.stringify(data));
}

// Accept only numeric identifiers with permitted separators.
function normalize(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }

  const original = String(value).trim();

  if (!/^[0-9\s-]+$/.test(original)) {
    return null;
  }

  const digits = original.replace(/[\s-]/g, "");

  if (![8, 12, 13, 14].includes(digits.length)) {
    return null;
  }

  return digits;
}

// Validate UPC/EAN/GTIN check digit.
function valid(code) {
  if (!code) return false;

  const digits = code.split("").map(Number);
  const checkDigit = digits.pop();

  let sum = 0;
  let weight = 3;

  for (let i = digits.length - 1; i >= 0; i--) {
    sum += digits[i] * weight;
    weight = weight === 3 ? 1 : 3;
  }

  return (10 - (sum % 10)) % 10 === checkDigit;
}

function addIdentifier(list, value, field, source) {
  const code = normalize(value);

  if (!code || !valid(code)) return;

  if (list.some(item => item.value === code)) return;

  list.push({
    value: code,
    field,
    source
  });
}

// Identify actual Schema.org Product objects.
// Only inspect their direct GTIN properties.
function isProduct(obj) {
  if (!obj || typeof obj !== "object") return false;

  const types = Array.isArray(obj["@type"])
    ? obj["@type"]
    : [obj["@type"]];

  return types.some(type => {
    if (typeof type !== "string") return false;

    const clean = type.toLowerCase();

    return (
      clean === "product" ||
      clean.endsWith("/product") ||
      clean.endsWith("#product")
    );
  });
}

// Collect Product nodes from JSON-LD.
// Traverse arrays and @graph only, not arbitrary nested objects.
function collectProducts(data, products = []) {
  if (Array.isArray(data)) {
    for (const item of data) {
      collectProducts(item, products);
    }
    return products;
  }

  if (!data || typeof data !== "object") {
    return products;
  }

  if (isProduct(data)) {
    products.push(data);
  }

  if (data["@graph"]) {
    collectProducts(data["@graph"], products);
  }

  return products;
}

function extractJsonLd(html) {
  const identifiers = [];

  const scripts =
    html.match(
      /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi
    ) || [];

  for (const script of scripts) {
    const body = script
      .replace(/^<script\b[^>]*>/i, "")
      .replace(/<\/script>$/i, "")
      .trim();

    try {
      const parsed = JSON.parse(body);
      const products = collectProducts(parsed);

      for (const product of products) {
        for (const field of GTIN_FIELDS) {
          const value = product[field];

          if (typeof value === "string" || typeof value === "number") {
            addIdentifier(
              identifiers,
              value,
              field,
              "Schema.org Product JSON-LD"
            );
          }

          if (Array.isArray(value)) {
            for (const item of value) {
              if (typeof item === "string" || typeof item === "number") {
                addIdentifier(
                  identifiers,
                  item,
                  field,
                  "Schema.org Product JSON-LD"
                );
              }
            }
          }
        }
      }
    } catch (error) {
      // Ignore invalid JSON-LD blocks.
    }
  }

  return identifiers;
}

// Extract GTINs only from Product-scoped HTML microdata.
// Nested non-Product itemtype scopes are excluded.
function extractMicrodata(html) {
  const identifiers = [];
  const stack = [];

  const voidTags = new Set([
    "area", "base", "br", "col", "embed", "hr",
    "img", "input", "link", "meta", "param",
    "source", "track", "wbr"
  ]);

  const tokens = html.match(/<\/?[^>]+>/g) || [];

  for (const token of tokens) {
    const closing = /^<\//.test(token);
    const tagMatch = token.match(/^<\/?\s*([a-z0-9:-]+)/i);

    if (!tagMatch) continue;

    const tagName = tagMatch[1].toLowerCase();

    if (closing) {
      if (stack.length) stack.pop();
      continue;
    }

    const parent = stack.length
      ? stack[stack.length - 1]
      : { product: false, blocked: false };

    const itemtypeMatch = token.match(/\bitemtype\s*=\s*["']([^"']+)["']/i);
    const itemtype = itemtypeMatch ? itemtypeMatch[1] : "";

    const declaresProduct =
      /schema\.org\/product(?:["'\s?#]|$)/i.test(itemtype);

    const declaresOtherType =
      itemtype.length > 0 && !declaresProduct;

    const current = {
      product: declaresProduct || parent.product,
      blocked: declaresOtherType || parent.blocked
    };

    const itempropMatch = token.match(/\bitemprop\s*=\s*["']([^"']+)["']/i);

    if (
      itempropMatch &&
      current.product &&
      !current.blocked
    ) {
      const field = itempropMatch[1].trim().toLowerCase();

      if (GTIN_FIELDS.has(field)) {
        const valueMatch =
          token.match(/\bcontent\s*=\s*["']([^"']+)["']/i) ||
          token.match(/\bvalue\s*=\s*["']([^"']+)["']/i);

        if (valueMatch) {
          addIdentifier(
            identifiers,
            valueMatch[1],
            field,
            "Schema.org Product microdata"
          );
        }
      }
    }

    if (!voidTags.has(tagName) && !/\/\s*>$/.test(token)) {
      stack.push(current);
    }
  }

  return identifiers;
}

function extractIdentifiers(html) {
  const results = [
    ...extractJsonLd(html),
    ...extractMicrodata(html)
  ];

  // Remove duplicates while preserving source information.
  const unique = new Map();

  for (const item of results) {
    const key = item.value + "|" + item.field;

    if (!unique.has(key)) {
      unique.set(key, item);
    }
  }

  return [...unique.values()];
}

function canonical(code) {
  // UPC-A and its equivalent zero-prefixed EAN-13.
  return code.length === 12 ? "0" + code : code;
}

function isUrl(value) {
  try {
    const url = new URL(value);

    if (!["http:", "https:"].includes(url.protocol)) {
      return false;
    }

    const host = url.hostname.toLowerCase();

    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local")
    ) {
      return false;
    }

    return true;
  } catch (error) {
    return false;
  }
}

async function inspect(url) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
      headers: {
        "user-agent": USER_AGENT,
        "accept": "text/html,application/xhtml+xml",
        "accept-language": "en-US,en;q=0.9"
      },
      redirect: "follow",
      signal: controller.signal
    });

    if (!response.ok) {
      return {
        ok: false,
        identifiers: [],
        upcs: [],
        reason: `Page returned HTTP ${response.status}.`
      };
    }

    const contentType =
      response.headers.get("content-type") || "";

    if (!/text\/html|application\/xhtml/i.test(contentType)) {
      return {
        ok: false,
        identifiers: [],
        upcs: [],
        reason: "URL did not return an HTML product page."
      };
    }

    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;

    while (true) {
      const part = await reader.read();

      if (part.done) break;

      size += part.value.length;

      if (size > MAX_BYTES) {
        await reader.cancel();
        break;
      }

      chunks.push(part.value);
    }

    const bytes = new Uint8Array(size);
    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }

    const html = new TextDecoder().decode(bytes);
    const identifiers = extractIdentifiers(html);
    const upcs = [...new Set(identifiers.map(x => x.value))];

    return {
      ok: true,
      identifiers,
      upcs,
      reason: upcs.length
        ? "Product-scoped GTIN identifier(s) extracted from accessible page data."
        : "Page loaded, but no product-scoped UPC/EAN/GTIN was found in accessible structured data."
    };

  } catch (error) {
    return {
      ok: false,
      identifiers: [],
      upcs: [],
      reason: error.name === "AbortError"
        ? "Product page timed out."
        : "Product page could not be fetched; the retailer may block automated requests."
    };

  } finally {
    clearTimeout(timer);
  }
}

function choose(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function makeSideData(result) {
  return {
    upcs: result.upcs,
    identifiers: result.identifiers,
    pageFetched: result.ok,
    note: result.reason
  };
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return send(res, 405, {
      error: "Use POST with amazon, secondary and secondaryType."
    });
  }

  let body = req.body || {};

  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch (error) {
      return send(res, 400, {
        error: "Invalid JSON request body."
      });
    }
  }

  const {
    amazon,
    secondary,
    secondaryType = "url"
  } = body;

  if (
    typeof amazon !== "string" ||
    !amazon.trim() ||
    typeof secondary !== "string" ||
    !secondary.trim()
  ) {
    return send(res, 400, {
      error: "Both product inputs are required."
    });
  }

  if (!isUrl(amazon.trim())) {
    return send(res, 400, {
      error: "Enter a valid full Amazon product URL."
    });
  }

  const amazonResult = await inspect(amazon.trim());

  let marketplaceResult;

  if (secondaryType === "code") {
    const code = normalize(secondary);

    if (!code || !valid(code)) {
      return send(res, 400, {
        error: "Enter a valid UPC/EAN/GTIN with a valid check digit."
      });
    }

    marketplaceResult = {
      ok: true,
      identifiers: [{
        value: code,
        field: "User-supplied identifier",
        source: "User input"
      }],
      upcs: [code],
      reason: "Barcode supplied by user; not independently verified against a marketplace page."
    };

  } else {
    if (!isUrl(secondary.trim())) {
      return send(res, 400, {
        error: "Enter a valid full marketplace product URL."
      });
    }

    marketplaceResult = await inspect(secondary.trim());
  }

  const amazonData = makeSideData(amazonResult);
  const marketplaceData = makeSideData(marketplaceResult);

  const amazonCodes = amazonResult.upcs;
  const marketplaceCodes = marketplaceResult.upcs;

  const marketplaceSet = new Set(
    marketplaceCodes.map(canonical)
  );

  const matches = amazonCodes
    .filter(code => marketplaceSet.has(canonical(code)));

  // Matching UPC: stop immediately.
  if (matches.length > 0) {
    const matchedUPC = choose(matches);

    return send(res, 200, {
      verdict: "UPC MATCH",
      message: "UPC MATCH — " + matchedUPC,
      matchedUPC,
      amazon: amazonData,
      marketplace: marketplaceData
    });
  }

  // Do not make missing-UPC conclusions when a page failed.
  if (
    !amazonResult.ok ||
    (secondaryType !== "code" && !marketplaceResult.ok)
  ) {
    return send(res, 200, {
      verdict: "INCONCLUSIVE",
      kind: "warning",
      message: "At least one product page could not be inspected reliably. No missing-UPC conclusion has been made.",
      amazon: amazonData,
      marketplace: marketplaceData,
      details: [
        "Amazon: " + amazonResult.reason,
        "Marketplace: " + marketplaceResult.reason
      ],
      note: "Only product-scoped structured data is checked. The app does not search external catalogs or conduct automatic product research."
    });
  }

  // Neither side has a UPC.
  if (!amazonCodes.length && !marketplaceCodes.length) {
    return send(res, 200, {
      verdict: "Both sites have no UPC",
      message: "Both sites have no UPC",
      amazon: amazonData,
      marketplace: marketplaceData
    });
  }

  // Amazon has no UPC.
  if (!amazonCodes.length) {
    return send(res, 200, {
      verdict: "No UPC found in Amazon",
      message: "No UPC found in Amazon",
      amazon: amazonData,
      marketplace: marketplaceData
    });
  }

  // Marketplace has no UPC.
  if (!marketplaceCodes.length) {
    return send(res, 200, {
      verdict: "No UPC found in Marketplace",
      message: "No UPC found in Marketplace",
      amazon: amazonData,
      marketplace: marketplaceData
    });
  }

  // Both sides have identifiers, but none match.
  // Select one from each side for manual comparison.
  const selectedAmazonUPC = choose(amazonCodes);
  const selectedMarketplaceUPC = choose(marketplaceCodes);

  return send(res, 200, {
    verdict: "UPC MISMATCH",
    kind: "warning",
    message: "No matching UPC was found. Review the selected identifiers and compare the actual products manually.",
    amazon: amazonData,
    marketplace: marketplaceData,
    selectedAmazonUPC,
    selectedMarketplaceUPC,
    otherAmazonUPCs: amazonCodes.filter(
      code => code !== selectedAmazonUPC
    ),
    otherMarketplaceUPCs: marketplaceCodes.filter(
      code => code !== selectedMarketplaceUPC
    ),
    details: [
      "Selected Amazon UPC: " + selectedAmazonUPC,
      "Selected Marketplace UPC: " + selectedMarketplaceUPC,
      "Other Amazon UPCs: " +
        amazonCodes.filter(code => code !== selectedAmazonUPC).join(", "),
      "Other Marketplace UPCs: " +
        marketplaceCodes.filter(code => code !== selectedMarketplaceUPC).join(", ")
    ],
    note: "Different UPCs alone do not prove that products are different. This is a manual comparison workflow; the app does not automatically research product identities."
  });
};
