
// UPC Comparison Check
// Vercel serverless function: /api/compare
//
// Supported barcode field names:
// UPC, EAB, GTIN, GTIN12, GTIN13,
// BARCODE, PRIMARY_BARCODE
//
// Extraction is restricted to product-related data.
// General page text and unrelated recommendations are not scanned.

const MAX_BYTES = 5000000;
const TIMEOUT_MS = 15000;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const FIELDS = [
  "UPC",
  "EAB",
  "GTIN",
  "GTIN12",
  "GTIN13",
  "BARCODE",
  "PRIMARY_BARCODE"
];

const FIELD_REGEX = new RegExp(
  `["']?(${FIELDS.join("|")})["']?\\s*[:=]\\s*["']?([0-9][0-9\\s-]{6,18}[0-9])`,
  "gi"
);

function send(res, status, data) {
  return res
    .status(status)
    .setHeader("Content-Type", "application/json; charset=utf-8")
    .send(JSON.stringify(data));
}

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

  if (
    !list.some(item =>
      item.value === code &&
      item.field === field
    )
  ) {
    list.push({
      value: code,
      field,
      source
    });
  }
}

function isProduct(obj) {
  if (!obj || typeof obj !== "object") return false;

  const types = Array.isArray(obj["@type"])
    ? obj["@type"]
    : [obj["@type"]];

  return types.some(type =>
    typeof type === "string" &&
    /(^|[/#])product$/i.test(type)
  );
}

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
  const found = [];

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
      const data = JSON.parse(body);
      const products = collectProducts(data);

      for (const product of products) {
        for (const field of FIELDS) {
          const key = Object.keys(product).find(
            k => k.toUpperCase() === field
          );

          if (!key) continue;

          const value = product[key];

          if (Array.isArray(value)) {
            for (const item of value) {
              addIdentifier(
                found,
                item,
                field,
                "Schema.org Product JSON-LD"
              );
            }
          } else {
            addIdentifier(
              found,
              value,
              field,
              "Schema.org Product JSON-LD"
            );
          }
        }
      }
    } catch (error) {
      // Ignore invalid JSON-LD.
    }
  }

  return found;
}

// Find product-specific records in embedded JSON.
function extractProductRecords(data, found, depth = 0) {
  if (
    depth > 18 ||
    !data ||
    typeof data !== "object"
  ) {
    return;
  }

  if (Array.isArray(data)) {
    for (const item of data) {
      extractProductRecords(item, found, depth + 1);
    }

    return;
  }

  const keys = Object.keys(data);
  const lowerKeys = keys.map(k => k.toLowerCase());

  const hasIdentity = lowerKeys.some(key =>
    [
      "@type",
      "name",
      "title",
      "product_name",
      "productname",
      "tcin",
      "asin",
      "product_id",
      "productid",
      "item_id",
      "itemid"
    ].includes(key)
  );

  if (hasIdentity) {
    for (const key of keys) {
      const field = FIELDS.find(
        f => f === key.toUpperCase()
      );

      if (!field) continue;

      const value = data[key];

      if (Array.isArray(value)) {
        for (const item of value) {
          addIdentifier(
            found,
            item,
            field,
            "Product data record"
          );
        }
      } else {
        addIdentifier(
          found,
          value,
          field,
          "Product data record"
        );
      }
    }
  }

  for (const [key, value] of Object.entries(data)) {
    if (
      /review|recommend|related|similar|suggest|cross.?sell|upsell/i.test(key)
    ) {
      continue;
    }

    if (value && typeof value === "object") {
      extractProductRecords(value, found, depth + 1);
    }
  }
}

function extractEmbeddedJson(html) {
  const found = [];

  const scripts =
    html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];

  for (const script of scripts) {
    const body = script
      .replace(/^<script\b[^>]*>/i, "")
      .replace(/<\/script>$/i, "")
      .trim();

    if (!body || body.length > 3000000) continue;

    // First attempt: parse valid JSON.
    try {
      const data = JSON.parse(body);
      extractProductRecords(data, found);
    } catch (error) {
      // Retailer scripts may contain JavaScript wrappers.
    }

    // Second attempt: find field/value pairs in product-like
    // records containing an identity field.
    const identityPattern =
      /["'](?:name|title|product_name|productName|tcin|asin|product_id|productId)["']\s*:/i;

    const objectPattern = /\{[^{}]{1,10000}\}/g;

    let objectMatch;

    while ((objectMatch = objectPattern.exec(body)) !== null) {
      const record = objectMatch[0];

      if (!identityPattern.test(record)) continue;

      FIELD_REGEX.lastIndex = 0;

      let match;

      while ((match = FIELD_REGEX.exec(record)) !== null) {
        addIdentifier(
          found,
          match[2],
          match[1].toUpperCase(),
          "Embedded product record"
        );
      }
    }
  }

  return found;
}

// Product microdata.
function extractMicrodata(html) {
  const found = [];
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

    const tag = tagMatch[1].toLowerCase();

    if (closing) {
      if (stack.length) stack.pop();
      continue;
    }

    const parent = stack.length
      ? stack[stack.length - 1]
      : false;

    const itemtype = (
      token.match(/\bitemtype\s*=\s*["']([^"']+)["']/i) || []
    )[1] || "";

    const isProductScope =
      /schema\.org\/product/i.test(itemtype);

    const productScope = parent || isProductScope;

    const itemprop = (
      token.match(/\bitemprop\s*=\s*["']([^"']+)["']/i) || []
    )[1];

    if (productScope && itemprop) {
      const field = itemprop.toUpperCase();

      if (FIELDS.includes(field)) {
        const value = (
          token.match(/\bcontent\s*=\s*["']([^"']+)["']/i) ||
          token.match(/\bvalue\s*=\s*["']([^"']+)["']/i) ||
          []
        )[1];

        if (value) {
          addIdentifier(
            found,
            value,
            field,
            "Product microdata"
          );
        }
      }
    }

    if (
      !voidTags.has(tag) &&
      !/\/\s*>$/.test(token)
    ) {
      stack.push(productScope);
    }
  }

  return found;
}

// Scan narrowly identified product-data areas for explicitly
// labeled identifiers. Does not scan the whole visible page.
function extractProductLabels(html) {
  const found = [];

  const sections = [
    /<main\b[^>]*>[\s\S]*?<\/main>/gi,
    /<[^>]+(?:id|class)=["'][^"']*(?:product|pdp|item)[^"']*["'][^>]*>[\s\S]*?<\/(?:section|div)>/gi
  ];

  for (const pattern of sections) {
    const matches = html.match(pattern) || [];

    for (const section of matches) {
      const cleaned = section
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ");

      const text = cleaned
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&quot;/gi, '"')
        .replace(/\s+/g, " ");

      const labelPattern =
        /\b(UPC|EAB|GTIN(?:12|13)?|BARCODE|PRIMARY_BARCODE)\b\s*(?:number|code)?\s*[:#=]\s*([0-9][0-9\s-]{6,18}[0-9])/gi;

      let match;

      while ((match = labelPattern.exec(text)) !== null) {
        addIdentifier(
          found,
          match[2],
          match[1].toUpperCase(),
          "Labeled product details"
        );
      }
    }
  }

  return found;
}

function extractIdentifiers(html) {
  const all = [
    ...extractJsonLd(html),
    ...extractEmbeddedJson(html),
    ...extractMicrodata(html),
    ...extractProductLabels(html)
  ];

  const unique = new Map();

  for (const item of all) {
    const key = item.value + "|" + item.field;

    if (!unique.has(key)) {
      unique.set(key, item);
    }
  }

  return [...unique.values()];
}

function canonical(code) {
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
        upcs: [],
        identifiers: [],
        reason: `Page returned HTTP ${response.status}.`
      };
    }

    const contentType =
      response.headers.get("content-type") || "";

    if (!/text\/html|application\/xhtml/i.test(contentType)) {
      return {
        ok: false,
        upcs: [],
        identifiers: [],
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
    const upcs = [
      ...new Set(identifiers.map(item => item.value))
    ];

    return {
      ok: true,
      identifiers,
      upcs,
      reason: upcs.length
        ? "Product-specific barcode identifier(s) detected."
        : "Page loaded, but no valid product-specific barcode was detected."
    };

  } catch (error) {
    return {
      ok: false,
      upcs: [],
      identifiers: [],
      reason: error.name === "AbortError"
        ? "Product page timed out."
        : "Product page could not be fetched."
    };

  } finally {
    clearTimeout(timer);
  }
}

function choose(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function sideData(result) {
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

  const a = await inspect(amazon.trim());

  let m;

  if (secondaryType === "code") {
    const code = normalize(secondary);

    if (!code || !valid(code)) {
      return send(res, 400, {
        error: "Enter a valid UPC/EAN/GTIN."
      });
    }

    m = {
      ok: true,
      upcs: [code],
      identifiers: [{
        value: code,
        field: "User-supplied identifier",
        source: "User input"
      }],
      reason: "Barcode supplied by user."
    };

  } else {
    if (!isUrl(secondary.trim())) {
      return send(res, 400, {
        error: "Enter a valid full marketplace product URL."
      });
    }

    m = await inspect(secondary.trim());
  }

  const amazonData = sideData(a);
  const marketplaceData = sideData(m);

  const marketSet = new Set(m.upcs.map(canonical));

  const matches = a.upcs.filter(
    code => marketSet.has(canonical(code))
  );

  if (matches.length) {
    const matchedUPC = choose(matches);

    return send(res, 200, {
      verdict: "UPC MATCH",
      message: "UPC MATCH — " + matchedUPC,
      matchedUPC,
      amazon: amazonData,
      marketplace: marketplaceData
    });
  }

  if (!a.ok || (secondaryType !== "code" && !m.ok)) {
    return send(res, 200, {
      verdict: "INCONCLUSIVE",
      kind: "warning",
      message: "At least one product page could not be inspected reliably.",
      amazon: amazonData,
      marketplace: marketplaceData,
      details: [
        "Amazon: " + a.reason,
        "Marketplace: " + m.reason
      ]
    });
  }

  if (!a.upcs.length && !m.upcs.length) {
    return send(res, 200, {
      verdict: "UPC NOT DETECTED",
      kind: "warning",
      message: "No product-specific UPC was detected on either page.",
      amazon: amazonData,
      marketplace: marketplaceData,
      note: "This does not prove that either product has no UPC. The retailer may store its barcode in data that the app cannot access."
    });
  }

  if (!a.upcs.length) {
    return send(res, 200, {
      verdict: "No UPC found in Amazon",
      message: "No UPC found in Amazon",
      amazon: amazonData,
      marketplace: marketplaceData
    });
  }

  if (!m.upcs.length) {
    return send(res, 200, {
      verdict: "No UPC found in Marketplace",
      message: "No UPC found in Marketplace",
      amazon: amazonData,
      marketplace: marketplaceData
    });
  }

  const selectedAmazonUPC = choose(a.upcs);
  const selectedMarketplaceUPC = choose(m.upcs);

  return send(res, 200, {
    verdict: "UPC MISMATCH",
    kind: "warning",
    message: "No matching UPC was found. Compare the selected identifiers manually.",
    amazon: amazonData,
    marketplace: marketplaceData,
    selectedAmazonUPC,
    selectedMarketplaceUPC,
    otherAmazonUPCs: a.upcs.filter(
      code => code !== selectedAmazonUPC
    ),
    otherMarketplaceUPCs: m.upcs.filter(
      code => code !== selectedMarketplaceUPC
    ),
    details: [
      "Selected Amazon UPC: " + selectedAmazonUPC,
      "Selected Marketplace UPC: " + selectedMarketplaceUPC,
      "Other Amazon UPCs: " +
        a.upcs.filter(code => code !== selectedAmazonUPC).join(", "),
      "Other Marketplace UPCs: " +
        m.upcs.filter(code => code !== selectedMarketplaceUPC).join(", ")
    ],
    note: "Different UPCs do not by themselves prove that products are different. This app supports manual comparison."
  });
};
