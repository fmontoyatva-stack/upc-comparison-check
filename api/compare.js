// UPC Comparison Check - Diagnostic Version
// Vercel serverless function: /api/compare
//
// Diagnostic purpose:
// Inspect the actual HTML returned by retailers and identify
// why product-specific UPC/EAN/GTIN values are not being extracted.

const MAX_BYTES = 5000000;
const TIMEOUT_MS = 20000;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const FIELDS = [
  "UPC",
  "EAN",
  "GTIN",
  "GTIN8",
  "GTIN12",
  "GTIN13",
  "GTIN14",
  "BARCODE",
  "PRIMARY_BARCODE"
];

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

  if (!list.some(item => item.value === code && item.field === field)) {
    list.push({
      value: code,
      field,
      source
    });
  }
}

function getField(obj, field) {
  if (!obj || typeof obj !== "object") return undefined;

  const key = Object.keys(obj).find(
    k => k.toUpperCase() === field
  );

  return key ? obj[key] : undefined;
}

// --------------------------------------------------
// JSON-LD PRODUCT EXTRACTION
// --------------------------------------------------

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

  const types = Array.isArray(data["@type"])
    ? data["@type"]
    : [data["@type"]];

  const isProduct = types.some(type =>
    typeof type === "string" &&
    /(^|[/#])product$/i.test(type)
  );

  if (isProduct) {
    products.push(data);
  }

  for (const value of Object.values(data)) {
    if (value && typeof value === "object") {
      collectProducts(value, products);
    }
  }

  return products;
}

function extractJsonLd(html) {
  const found = [];

  const scripts = html.match(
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
          const value = getField(product, field);

          if (Array.isArray(value)) {
            for (const item of value) {
              addIdentifier(
                found,
                item,
                field,
                "Schema.org Product JSON-LD"
              );
            }
          } else if (value !== undefined) {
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
      // Invalid JSON-LD is recorded by diagnostics separately.
    }
  }

  return found;
}

// --------------------------------------------------
// EMBEDDED PRODUCT DATA EXTRACTION
// --------------------------------------------------

function extractProductRecords(data, found, depth = 0) {
  if (
    depth > 20 ||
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
    for (const field of FIELDS) {
      const value = getField(data, field);

      if (Array.isArray(value)) {
        for (const item of value) {
          addIdentifier(
            found,
            item,
            field,
            "Embedded product data"
          );
        }
      } else if (value !== undefined) {
        addIdentifier(
          found,
          value,
          field,
          "Embedded product data"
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

  const scripts = html.match(
    /<script\b[^>]*>[\s\S]*?<\/script>/gi
  ) || [];

  for (const script of scripts) {
    const body = script
      .replace(/^<script\b[^>]*>/i, "")
      .replace(/<\/script>$/i, "")
      .trim();

    if (!body || body.length > 3000000) continue;

    try {
      const data = JSON.parse(body);
      extractProductRecords(data, found);
    } catch (error) {
      // Some retailer scripts are JavaScript rather than pure JSON.
    }

    // Inspect simple embedded product objects.
    const objectPattern = /\{[^{}]{1,12000}\}/g;
    const identityPattern =
      /["'](?:name|title|product_name|productName|tcin|asin|product_id|productId)["']\s*:/i;

    let objectMatch;

    while ((objectMatch = objectPattern.exec(body)) !== null) {
      const record = objectMatch[0];

      if (!identityPattern.test(record)) continue;

      const fieldPattern = new RegExp(
        `["']?(${FIELDS.join("|")})["']?\\s*[:=]\\s*["']?([0-9][0-9\\s-]{6,18}[0-9])`,
        "gi"
      );

      let match;

      while ((match = fieldPattern.exec(record)) !== null) {
        addIdentifier(
          found,
          match[2],
          match[1].toUpperCase(),
          "Embedded product object"
        );
      }
    }
  }
module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return send(res, 405, {
      error: "Use POST with amazon, secondary and secondaryType."
    });
  }

  let body = req.body || {};

  // Keep the rest of your existing API handler code here.
};
  return found;
}
