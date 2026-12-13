
// UPC Comparison Check
// Vercel serverless API: /api/compare
//
// Supported:
// - Amazon ASIN or full Amazon product URL
// - Marketplace product URL
// - Manually entered UPC / EAN / GTIN
//
// Important:
// This version extracts identifiers exposed in accessible product pages.
// It does not perform external manufacturer-catalog research or image comparison.

const MAX_BYTES = 3000000;
const TIMEOUT_MS = 15000;

const USER_AGENT =
  'Mozilla/5.0 (compatible; UPCComparisonCheck/2.0)';

function send(res, status, data) {
  return res
    .status(status)
    .setHeader('Content-Type', 'application/json; charset=utf-8')
    .send(JSON.stringify(data));
}

// Accept supported GS1 barcode lengths.
function normalize(value) {
  const code = String(value ?? '').replace(/\D/g, '');
  return [8, 12, 13, 14].includes(code.length) ? code : null;
}

// Validate the GS1 check digit.
function isValidBarcode(code) {
  if (!code) return false;

  const digits = code.split('').map(Number);
  const checkDigit = digits.pop();

  let sum = 0;
  let weight = 3;

  for (let i = digits.length - 1; i >= 0; i--) {
    sum += digits[i] * weight;
    weight = weight === 3 ? 1 : 3;
  }

  return (10 - (sum % 10)) % 10 === checkDigit;
}

function addBarcode(set, value) {
  const code = normalize(value);

  if (code && isValidBarcode(code)) {
    set.add(code);
  }
}

// UPC-A and EAN-13 can represent the same product.
// A 12-digit UPC-A is equivalent to its leading-zero EAN-13.
function canonical(code) {
  return code.length === 12 ? '0' + code : code;
}

function chooseRandom(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function isSafePublicUrl(value) {
  try {
    const url = new URL(value);

    if (!['http:', 'https:'].includes(url.protocol)) {
      return false;
    }

    const host = url.hostname.toLowerCase();

    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host === '0.0.0.0' ||
      host === '::1'
    ) {
      return false;
    }

    // Block private and loopback IPv4 addresses.
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);

    if (ipv4) {
      const parts = ipv4.slice(1).map(Number);

      if (parts.some(n => n > 255)) return false;

      const [a, b] = parts;

      if (
        a === 10 ||
        a === 127 ||
        a === 0 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

// Accept either a 10-character Amazon ASIN or a full product URL.
function getAmazonUrl(value) {
  const input = String(value || '').trim();

  if (/^[A-Z0-9]{10}$/i.test(input)) {
    return `https://www.amazon.com/dp/${input.toUpperCase()}`;
  }

  try {
    const url = new URL(input);

    if (!isSafePublicUrl(input)) return null;

    const match = url.pathname.match(
      /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i
    );

    if (match) return url.toString();

    return null;
  } catch {
    return null;
  }
}

function extractBarcodes(html) {
  const found = new Set();

  // Extract identifiers from JSON-LD structured product data.
  const scripts =
    html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];

  for (const script of scripts) {
    const typeMatch = script.match(/\btype\s*=\s*["']([^"']+)["']/i);

    if (!typeMatch || !/application\/ld\+json/i.test(typeMatch[1])) {
      continue;
    }

    const body = script
      .replace(/^<script\b[^>]*>/i, '')
      .replace(/<\/script>\s*$/i, '');

    try {
      const data = JSON.parse(body);
      walkStructuredData(data, found);
    } catch {
      // Ignore malformed JSON-LD blocks.
    }
  }

  // Extract identifiers from metadata tags.
  const metas = html.match(/<meta\b[^>]*>/gi) || [];

  for (const tag of metas) {
    const nameMatch = tag.match(
      /\b(?:itemprop|property|name)\s*=\s*["']([^"']+)["']/i
    );

    const contentMatch = tag.match(
      /\bcontent\s*=\s*["']([^"']+)["']/i
    );

    if (
      nameMatch &&
      contentMatch &&
      /^(gtin8|gtin12|gtin13|gtin14|upc|ean|barcode)$/i.test(
        nameMatch[1]
      )
    ) {
      addBarcode(found, contentMatch[1]);
    }
  }

  // Look for labeled barcode values in visible page text.
  const visibleText = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ');

  const labeledPattern =
    /(?:UPC(?:-A)?|EAN(?:-8|-\s?13)?|GTIN(?:-8|-12|-13|-14)?|barcode|universal product code)\s*(?:number|code|#|:|-)?\s*[:#-]?\s*([0-9][0-9\s-]{6,20}[0-9])/gi;

  let match;

  while ((match = labeledPattern.exec(visibleText)) !== null) {
    addBarcode(found, match[1]);
  }

  // Also inspect common barcode property names in embedded page data.
  const embeddedPattern =
    /["'](?:gtin8|gtin12|gtin13|gtin14|upc|ean|barcode)["']\s*:\s*["']?([0-9]{8,14})/gi;

  while ((match = embeddedPattern.exec(html)) !== null) {
    addBarcode(found, match[1]);
  }

  return [...found];
}

function walkStructuredData(value, found) {
  if (!value || typeof value !== 'object') return;

  if (Array.isArray(value)) {
    for (const item of value) {
      walkStructuredData(item, found);
    }
    return;
  }

  for (const [key, item] of Object.entries(value)) {
    if (
      /^(gtin8|gtin12|gtin13|gtin14|upc|ean|barcode|productid)$/i.test(key) &&
      (typeof item === 'string' || typeof item === 'number')
    ) {
      addBarcode(found, item);
    }

    if (item && typeof item === 'object') {
      walkStructuredData(item, found);
    }
  }
}

async function inspectProductPage(url) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    TIMEOUT_MS
  );

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'user-agent': USER_AGENT,
        'accept': 'text/html,application/xhtml+xml',
        'accept-language': 'en-US,en;q=0.9'
      },
      redirect: 'follow',
      signal: controller.signal
    });

    if (!response.ok) {
      return {
        ok: false,
        upcs: [],
        reason: `Product page returned HTTP ${response.status}.`
      };
    }

    const contentType = response.headers.get('content-type') || '';

    if (!/text\/html|application\/xhtml/i.test(contentType)) {
      return {
        ok: false,
        upcs: [],
        reason: 'The URL did not return an HTML product page.'
      };
    }

    if (!response.body) {
      return {
        ok: false,
        upcs: [],
        reason: 'The product page returned no readable content.'
      };
    }

    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;

    while (true) {
      const result = await reader.read();

      if (result.done) break;

      totalBytes += result.value.length;

      if (totalBytes > MAX_BYTES) {
        truncated = true;
        await reader.cancel();
        break;
      }

      chunks.push(result.value);
    }

    const bytes = new Uint8Array(totalBytes);

    let offset = 0;

    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }

    const html = new TextDecoder().decode(bytes);
    const upcs = extractBarcodes(html);

    return {
      ok: true,
      upcs,
      reason: upcs.length
        ? 'Barcode identifier(s) extracted from accessible page data.'
        : truncated
          ? 'The accessible page data was limited; no barcode was found in the inspected portion.'
          : 'The page loaded, but no valid labeled UPC/EAN/GTIN was found in accessible page data.'
    };

  } catch (error) {
    return {
      ok: false,
      upcs: [],
      reason: error.name === 'AbortError'
        ? 'The product page timed out.'
        : 'The product page could not be fetched. The retailer may block automated requests.'
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return send(res, 405, {
      error: 'Use POST with amazon, secondary and secondaryType.'
    });
  }

  try {
    let body = req.body || {};

    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return send(res, 400, {
          error: 'Invalid JSON request body.'
        });
      }
    }

    const {
      amazon,
      secondary,
      secondaryType = 'url'
    } = body;

    if (
      typeof amazon !== 'string' ||
      !amazon.trim() ||
      typeof secondary !== 'string' ||
      !secondary.trim()
    ) {
      return send(res, 400, {
        error: 'Both product inputs are required.'
      });
    }

    const amazonUrl = getAmazonUrl(amazon);

    if (!amazonUrl) {
      return send(res, 400, {
        error: 'Enter a valid 10-character Amazon ASIN or full Amazon product URL.'
      });
    }

    // Inspect Amazon first.
    const amazonResult = await inspectProductPage(amazonUrl);

    let marketplaceResult;

    if (secondaryType === 'code') {
      const suppliedCode = normalize(secondary);

      if (!suppliedCode || !isValidBarcode(suppliedCode)) {
        return send(res, 400, {
          error: 'Enter a valid UPC/EAN/GTIN with a correct check digit.'
        });
      }

      marketplaceResult = {
        ok: true,
        upcs: [suppliedCode],
        reason: 'Barcode supplied by the user; it was not independently verified against a marketplace page.'
      };

    } else {
      if (!isSafePublicUrl(secondary.trim())) {
        return send(res, 400, {
          error: 'Enter a valid public marketplace product URL.'
        });
      }

      marketplaceResult = await inspectProductPage(
        secondary.trim()
      );
    }

    const amazonData = {
      upcs: amazonResult.upcs,
      pageFetched: amazonResult.ok,
      note: amazonResult.reason
    };

    const marketplaceData = {
      upcs: marketplaceResult.upcs,
      pageFetched: marketplaceResult.ok,
      note: marketplaceResult.reason
    };

    // If either page could not be inspected, do not assume that
    // a missing UPC means the product has no barcode.
    if (!amazonResult.ok || !marketplaceResult.ok) {
      return send(res, 200, {
        verdict: 'INCONCLUSIVE',
        kind: 'warning',
        message: 'At least one product could not be inspected reliably. No missing-UPC conclusion has been made.',
        amazon: amazonData,
        marketplace: marketplaceData,
        details: [
          'Amazon: ' + amazonResult.reason,
          'Marketplace: ' + marketplaceResult.reason
        ],
        note: 'This backend reads identifiers exposed in submitted pages. It does not search external manufacturer catalogs or the wider web.'
      });
    }

    // Compare UPC-A and equivalent leading-zero EAN-13 values.
    const marketplaceSet = new Set(
      marketplaceResult.upcs.map(canonical)
    );

    const matches = amazonResult.upcs.filter(code =>
      marketplaceSet.has(canonical(code))
    );

    // Matching UPC: report only UPC MATCH and stop.
    if (matches.length > 0) {
      return send(res, 200, {
        verdict: 'UPC MATCH',
        message: 'UPC MATCH'
      });
    }

    // Both sites have no UPC.
    if (
      amazonResult.upcs.length === 0 &&
      marketplaceResult.upcs.length === 0
    ) {
      return send(res, 200, {
        verdict: 'Both sites have no UPC',
        message: 'Both sites have no UPC'
      });
    }

    // Amazon has no UPC.
    if (amazonResult.upcs.length === 0) {
      return send(res, 200, {
        verdict: 'No UPC found in Amazon',
        message: 'No UPC found in Amazon'
      });
    }

    // Marketplace has no UPC.
    if (marketplaceResult.upcs.length === 0) {
      return send(res, 200, {
        verdict: 'No UPC found in Marketplace',
        message: 'No UPC found in Marketplace'
      });
    }

    // No UPC match: randomly select one identifier from each side.
    const selectedAmazonUPC = chooseRandom(amazonResult.upcs);
    const selectedMarketplaceUPC = chooseRandom(
      marketplaceResult.upcs
    );

    const otherAmazonUPCs = amazonResult.upcs.filter(
      code => code !== selectedAmazonUPC
    );

    const otherMarketplaceUPCs = marketplaceResult.upcs.filter(
      code => code !== selectedMarketplaceUPC
    );

    return send(res, 200, {
      verdict: 'UPC MISMATCH',
      kind: 'warning',
      message: 'No matching UPC was found. One UPC from each side has been selected for further product-identity review.',
      amazon: amazonData,
      marketplace: marketplaceData,
      selectedAmazonUPC,
      selectedMarketplaceUPC,
      otherAmazonUPCs,
      otherMarketplaceUPCs,
      details: [
        'Selected Amazon UPC: ' + selectedAmazonUPC,
        'Selected Marketplace UPC: ' + selectedMarketplaceUPC,
        'Other Amazon UPCs: ' + (otherAmazonUPCs.join(', ') || 'None'),
        'Other Marketplace UPCs: ' + (otherMarketplaceUPCs.join(', ') || 'None')
      ],
      note: 'This result confirms that the extracted UPCs do not match. Detailed product research, images, manufacturer verification and citations are not yet integrated into this backend.'
    });

  } catch (error) {
    return send(res, 500, {
      error: 'An unexpected server error occurred.',
      details: error.message || 'Unknown error'
    });
  }
};
