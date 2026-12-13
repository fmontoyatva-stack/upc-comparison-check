
// UPC Comparison Check
// Vercel serverless API: /api/compare
//
// Extraction sources:
// 1. Schema.org Product JSON-LD.
// 2. Product-scoped HTML microdata.
// 3. Product-specific primary_barcode fields.
// 4. Clearly labeled UPC/EAN/GTIN fields in the main product section.
//
// Does not blindly scan all page text or all embedded product records.

const MAX_BYTES = 4000000;
const TIMEOUT_MS = 15000;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

const GTIN_FIELDS = new Set([
  "gtin",
  "gtin8",
  "gtin12",
  "gtin13",
  "gtin14",
  "upc",
  "ean",
  "barcode",
  "primary_barcode"
]);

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

  const exists = list.some(
    item => item.value === code &&
            item.field === field
  );

  if (!exists) {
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

  return types.some(type => {
    if (typeof type !== "string") return false;

    const t = type.toLowerCase();

    return (
      t === "product" ||
      t.endsWith("/product") ||
      t.endsWith("#product")
    );
  });
}

// Extract Product objects from JSON-LD.
// Only traverse arrays and @graph.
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
        for (const field of [
          "gtin",
          "gtin8",
          "gtin12",
          "gtin13",
          "gtin14"
        ]) {
          const value = product[field];

          if (typeof value === "string" ||
              typeof value === "number") {
            addIdentifier(
              identifiers,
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

  return identifiers;
}

// Extract identifiers from a product record.
// primary_barcode is accepted only when the record
// has recognizable product identity fields.
function hasProductIdentity(obj) {
  if (!obj || typeof obj !== "object") return false;

  const identityFields = [
    "@type",
    "name",
    "title",
    "product_name",
    "productName",
    "tcin",
    "asin",
    "product_id",
    "productId",
    "item_id",
    "itemId"
  ];

  return identityFields.some(field => {
    const value = obj[field];

    return (
      typeof value === "string" ||
      typeof value === "number" ||
      (Array.isArray(value) && value.length > 0)
    );
  });
}

// Extract Target-style product records.
// A barcode is accepted only from a record with product identity.
function extractProductRecords(data, identifiers, depth = 0) {
  if (depth > 15 || !data || typeof data !== "object") {
    return;
  }

  if (Array.isArray(data)) {
    for (const item of data) {
      extractProductRecords(item, identifiers, depth + 1);
    }

    return;
  }

  const productRecord = hasProductIdentity(data);

  if (productRecord) {
    for (const field of [
      "primary_barcode",
      "gtin",
      "gtin8",
      "gtin12",
      "gtin13",
      "gtin14",
      "upc",
      "ean",
      "barcode"
    ]) {
      const value = data[field];

      if (typeof value === "string" ||
          typeof value === "number") {
        addIdentifier(
          identifiers,
          value,
          field,
          "Product data record"
        );
      }
    }
  }

  // Continue through product data structures.
  // Do not descend into reviews or recommendation lists.
  for (const [key, value] of Object.entries(data)) {
    if (
      /review|recommend|related|similar|suggest|cross.?sell|upsell/i.test(key)
    ) {
      continue;
    }

    if (value && typeof value === "object") {
      extractProductRecords(value, identifiers, depth + 1);
    }
  }
}

function extractEmbeddedProductData(html) {
  const identifiers = [];

  const scripts =
    html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];

  for (const script of scripts) {
    const body = script
      .replace(/^<script\b[^>]*>/i, "")
      .replace(/<\/script>$/i, "")
      .trim();

    if (!body || body.length > 2000000) continue;

    // Parse JSON scripts where possible.
    try {
      const parsed = JSON.parse(body);

      extractProductRecords(parsed, identifiers);
    } catch (error) {
      // Some retailer scripts are JavaScript rather than pure JSON.
      // Use a narrowly scoped field extraction below.
    }

    // Recognize primary_barcode only when it appears
    // beside product identity fields in the same JSON-like object.
    const recordPattern =
      /\{[^{}]{0,5000}"(?:name|title|product_name|productName|tcin|asin|product_id|productId)"[^{}]{0,5000}"(?:primary_barcode|gtin|gtin8|gtin12|gtin13|gtin14|upc|ean)"\s*:\s*["']?([0-9\s-]{8,20})["']?[^{}]*\}/gi;

    let match;

    while ((match = recordPattern.exec(body)) !== null) {
      const recordText = match[0];

      const fieldMatch = recordText.match(
        /"(primary_barcode|gtin|gtin8|gtin12|gtin13|gtin14|upc|ean)"\s*:\s*["']?([0-9\s-]{8,20})/i
      );

      if (fieldMatch) {
        addIdentifier(
          identifiers,
          fieldMatch[2],
          fieldMatch[1],
          "Embedded product data"
        );
      }
    }
  }

  return identifiers;
}

// Product-scoped microdata extraction.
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

    const itemtypeMatch = token.match(
      /\bitemtype\s*=\s*["']([^"']+)["']/i
    );

    const itemtype = itemtypeMatch
      ? itemtypeMatch[1]
      : "";

    const declaresProduct =
      /schema\.org\/product(?:["'\s?#]|$)/i.test(itemtype);

    const declaresOtherType =
      itemtype.length > 0 && !declaresProduct;

    const current = {
      product: declaresProduct || parent.product,
      blocked: declaresOtherType || parent.blocked
    };

    const itempropMatch = token.match(
      /\bitemprop\s*=\s*["']([^"']+)["']/i
    );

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

    if (
      !voidTags.has(tagName) &&
      !/\/\s*>$/.test(token)
    ) {
      stack.push(current);
    }
  }

  return identifiers;
}

// Read explicitly labeled UPC/EAN/GTIN fields from
// the main product area, not from the entire document.
function extractLabeledProductBarcode(html) {
  const identifiers = [];

  const mainMatch =
    html.match(/<main\b[^>]*>[\s\S]*?<\/main>/i) ||
    html.match(
      /<div\b[^>]*(?:id|class)=["'][^"']*(?:product-details|product-information|product-detail|product-info)[^"']*["'][^>]*>[\s\S]*?<\/div>/i
    );

  if (!mainMatch) return identifiers;

  let content = mainMatch[0];

  content = content
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");

  const patterns = [
    /\bUPC(?:-A)?\s*(?:number|code)?\s*[:#]\s*([0-9][0-9\s-]{6,18}[0-9])/gi,
    /\bEAN(?:-13|-8)?\s*(?:number|code)?\s*[:#]\s*([0-9][0-9\s-]{6,18}[0-9])/gi,
    /\bGTIN(?:-8|-12|-13|-14)?\s*(?:number|code)?\s*[:#]\s*([0-9][0-9\s-]{6,18}[0-9])/gi,
    /\bbarcode\s*(?:number|code)?\s*[:#]\s*([0-9][0-9\s-]{6,18}[0-9])/gi
  ];

  for (const pattern of patterns) {
    let match;

    while ((match = pattern.exec(content)) !== null) {
      addIdentifier(
        identifiers,
        match[1],
        "labeled product barcode",
        "Main product section"
      );
    }
  }

  return identifiers;
}

function extractIdentifiers(html) {
  const all = [
    ...extractJsonLd(html),
    ...extractEmbeddedProductData(html),
    ...extractMicrodata(html),
    ...extractLabeledProductBarcode(html)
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
  // UPC-A and its zero-prefixed EAN-13 equivalent.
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
    const upcs = [
      ...new Set(identifiers.map(item => item.value))
    ];

    return {
      ok: true,
      identifiers,
      upcs,
      reason: upcs.length
        ? "Product-specific barcode identifier(s) found."
        : "Page loaded, but no product-specific UPC/EAN/GTIN was detected in accessible page data."
    };

  } catch (error) {
    return {
      ok: false,
      identifiers: [],
      upcs: [],
      reason: error.name === "AbortError"
        ? "Product page timed out."
        : "Product page could not be fetched; retailer may block automated requests."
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

  const matches = amazonCodes.filter(
    code => marketplaceSet.has(canonical(code))
  );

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
      note: "The app reads accessible product-specific page data. It does not automatically research external catalogs."
    });
  }

  // Do not claim both sites have no UPC merely because
  // the accessible pages did not expose a product barcode.
  if (!amazonCodes.length && !marketplaceCodes.length) {
    return send(res, 200, {
      verdict: "UPC NOT DETECTED",
      kind: "warning",
      message: "No product-specific UPC was detected on either page.",
      amazon: amazonData,
      marketplace: marketplaceData,
      details: [
        "Amazon: " + amazonResult.reason,
        "Marketplace: " + marketplaceResult.reason
      ],
      note: "This does not prove that the products have no UPC. The barcode may be stored in page data that the app cannot access."
    });
  }

  if (!amazonCodes.length) {
    return send(res, 200, {
      verdict: "No UPC found in Amazon",
      message: "No UPC found in Amazon",
      amazon: amazonData,
      marketplace: marketplaceData,
      note: "No product-specific UPC was detected in the accessible Amazon page data."
    });
  }

  if (!marketplaceCodes.length) {
    return send(res, 200, {
      verdict: "No UPC found in Marketplace",
      message: "No UPC found in Marketplace",
      amazon: amazonData,
      marketplace: marketplaceData,
      note: "No product-specific UPC was detected in the accessible marketplace page data."
    });
  }

  const selectedAmazonUPC = choose(amazonCodes);
  const selectedMarketplaceUPC = choose(marketplaceCodes);

  return send(res, 200, {
    verdict: "UPC MISMATCH",
    kind: "warning",
    message: "No matching UPC was found. Compare the selected product identifiers manually.",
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
    note: "Different UPCs alone do not prove that products are different. This app supports manual product comparison and does not automatically research product identities."
  });
};
