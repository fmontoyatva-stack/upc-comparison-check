
// UPC Comparison Check
// Vercel serverless function: /api/compare
// Web research powered by Tavily Search API.
//
// Required Vercel environment variable:
// TAVILY_API_KEY
//
// Keeps the existing frontend request format:
// { amazon, secondary, secondaryType }

const MAX_HTML_BYTES = 1800000;
const PAGE_TIMEOUT = 9000;
const SEARCH_TIMEOUT = 18000;
const USER_AGENT =
  'Mozilla/5.0 (compatible; UPCComparisonCheck/3.0)';

function send(res, status, data) {
  return res
    .status(status)
    .setHeader('Content-Type', 'application/json; charset=utf-8')
    .send(JSON.stringify(data));
}

function normalizeBarcode(value) {
  const code = String(value ?? '').replace(/\D/g, '');
  return [8, 12, 13, 14].includes(code.length) ? code : null;
}

function validBarcode(code) {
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

function canonical(code) {
  return code.length === 12 ? '0' + code : code;
}

function addBarcode(found, value, source, evidence) {
  const code = normalizeBarcode(value);

  if (!code || !validBarcode(code)) return;

  if (!found.has(code)) {
    found.set(code, {
      code,
      sources: [],
      evidence: []
    });
  }

  const item = found.get(code);

  if (source && !item.sources.includes(source)) {
    item.sources.push(source);
  }

  if (evidence && !item.evidence.includes(evidence)) {
    item.evidence.push(evidence);
  }
}

function chooseRandom(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function safeUrl(value) {
  try {
    const u = new URL(value);

    if (!['http:', 'https:'].includes(u.protocol)) return false;

    const host = u.hostname.toLowerCase();

    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host === '0.0.0.0' ||
      host === '::1'
    ) return false;

    const ip = host.match(
      /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
    );

    if (ip) {
      const p = ip.slice(1).map(Number);

      if (p.some(n => n > 255)) return false;

      const [a, b] = p;

      if (
        a === 10 ||
        a === 127 ||
        a === 0 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
      ) return false;
    }

    return true;
  } catch {
    return false;
  }
}

function getAmazonUrl(value) {
  const input = String(value || '').trim();

  if (/^[A-Z0-9]{10}$/i.test(input)) {
    return `https://www.amazon.com/dp/${input.toUpperCase()}`;
  }

  try {
    const u = new URL(input);

    if (!safeUrl(input)) return null;

    const match = u.pathname.match(
      /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i
    );

    return match ? u.toString() : null;
  } catch {
    return null;
  }
}

function getAsin(url) {
  const match = url.match(
    /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i
  );

  return match ? match[1].toUpperCase() : '';
}

function cleanText(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPageData(html) {
  const found = new Map();
  const data = {
    title: '',
    brand: '',
    model: '',
    sku: '',
    description: '',
    image: ''
  };

  const scripts = html.match(
    /<script\b[^>]*>[\s\S]*?<\/script>/gi
  ) || [];

  function walk(obj) {
    if (!obj || typeof obj !== 'object') return;

    if (Array.isArray(obj)) {
      obj.forEach(walk);
      return;
    }

    if (!data.title && obj.name) {
      data.title = cleanText(obj.name);
    }

    if (!data.description && obj.description) {
      data.description = cleanText(obj.description);
    }

    if (!data.image && obj.image) {
      data.image = Array.isArray(obj.image)
        ? obj.image[0]
        : typeof obj.image === 'object'
          ? obj.image.url || ''
          : obj.image;
    }

    if (!data.brand && obj.brand) {
      data.brand = cleanText(
        typeof obj.brand === 'object'
          ? obj.brand.name
          : obj.brand
      );
    }

    if (!data.model && obj.model) {
      data.model = String(obj.model);
    }

    if (!data.sku && obj.sku) {
      data.sku = String(obj.sku);
    }

    for (const [key, value] of Object.entries(obj)) {
      if (
        /^(gtin8|gtin12|gtin13|gtin14|upc|ean|barcode)$/i.test(key)
      ) {
        addBarcode(found, value, 'Submitted product page', key);
      }

      if (value && typeof value === 'object') walk(value);
    }
  }

  for (const script of scripts) {
    const type = script.match(
      /\btype\s*=\s*["']([^"']+)["']/i
    );

    if (!type || !/application\/ld\+json/i.test(type[1])) {
      continue;
    }

    const body = script
      .replace(/^<script\b[^>]*>/i, '')
      .replace(/<\/script>\s*$/i, '');

    try {
      walk(JSON.parse(body));
    } catch {
      // Ignore invalid structured data.
    }
  }

  if (!data.title) {
    const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (title) data.title = cleanText(title[1]);
  }

  if (!data.title) {
    const og = html.match(
      /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i
    );
    if (og) data.title = cleanText(og[1]);
  }

  const metas = html.match(/<meta\b[^>]*>/gi) || [];

  for (const tag of metas) {
    const name = tag.match(
      /\b(?:name|property|itemprop)=["']([^"']+)["']/i
    );
    const content = tag.match(
      /\bcontent=["']([^"']+)["']/i
    );

    if (!name || !content) continue;

    const key = name[1].toLowerCase();
    const value = cleanText(content[1]);

    if (
      /^(gtin8|gtin12|gtin13|gtin14|upc|ean|barcode)$/.test(key)
    ) {
      addBarcode(found, value, 'Submitted product page', key);
    }

    if (!data.description && key === 'description') {
      data.description = value;
    }

    if (!data.image && key === 'og:image') {
      data.image = content[1];
    }
  }

  const visible = cleanText(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  );

  const labeled =
    /(?:UPC(?:-A)?|EAN(?:-8|-\s?13)?|GTIN(?:-8|-12|-13|-14)?|barcode|universal product code)\s*(?:number|code|#|:|-)?\s*[:#-]?\s*([0-9][0-9\s-]{6,20}[0-9])/gi;

  let match;

  while ((match = labeled.exec(visible)) !== null) {
    addBarcode(
      found,
      match[1],
      'Submitted product page',
      'Labeled barcode text'
    );
  }

  return {
    data,
    barcodes: [...found.values()]
  };
}

async function inspectPage(url) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    PAGE_TIMEOUT
  );

  try {
    const response = await fetch(url, {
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
        data: {},
        barcodes: [],
        reason: `Page returned HTTP ${response.status}.`
      };
    }

    const type = response.headers.get('content-type') || '';

    if (!/text\/html|application\/xhtml/i.test(type)) {
      return {
        ok: false,
        data: {},
        barcodes: [],
        reason: 'The URL did not return an HTML page.'
      };
    }

    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;

    while (true) {
      const part = await reader.read();
      if (part.done) break;

      size += part.value.length;

      if (size > MAX_HTML_BYTES) {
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
    const extracted = extractPageData(html);

    return {
      ok: true,
      data: extracted.data,
      barcodes: extracted.barcodes,
      reason: extracted.barcodes.length
        ? 'Product page loaded and barcode data extracted.'
        : 'Page loaded, but no barcode was exposed in its accessible data.'
    };
  } catch (error) {
    return {
      ok: false,
      data: {},
      barcodes: [],
      reason: error.name === 'AbortError'
        ? 'Product page timed out.'
        : 'Retailer blocked or prevented automated page access.'
    };
  } finally {
    clearTimeout(timer);
  }
}

// Search the web using Tavily.
// API key is only read on the Vercel server.
async function tavilySearch(query) {
  const key = process.env.TAVILY_API_KEY;

  if (!key) {
    throw new Error(
      'TAVILY_API_KEY is missing from Vercel Environment Variables.'
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    SEARCH_TIMEOUT
  );

  try {
    const response = await fetch(
      'https://api.tavily.com/search',
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          query,
          topic: 'general',
          search_depth: 'advanced',
          max_results: 6,
          include_answer: true,
          include_raw_content: 'text',
          include_images: true
        }),
        signal: controller.signal
      }
    );

    const result = await response.json();

    if (!response.ok) {
      throw new Error(
        result.message ||
        `Tavily returned HTTP ${response.status}.`
      );
    }

    return result;
  } finally {
    clearTimeout(timer);
  }
}

function extractSearchBarcodes(searchResults, found) {
  for (const result of searchResults) {
    const source = result.url || 'Web search result';
    const content = [
      result.title || '',
      result.content || '',
      result.raw_content || ''
    ].join(' ');

    // Barcode explicitly labeled in text.
    const labeled =
      /(?:UPC(?:-A)?|EAN(?:-8|-\s?13)?|GTIN(?:-8|-12|-13|-14)?|barcode|universal product code)\s*(?:number|code|#|:|-)?\s*[:#-]?\s*([0-9][0-9\s-]{6,20}[0-9])/gi;

    let match;

    while ((match = labeled.exec(content)) !== null) {
      addBarcode(
        found,
        match[1],
        source,
        'Barcode explicitly labeled in search result'
      );
    }

    // Structured barcode fields.
    const structured =
      /["'](?:gtin8|gtin12|gtin13|gtin14|upc|ean|barcode)["']\s*:\s*["']?([0-9]{8,14})/gi;

    while ((match = structured.exec(content)) !== null) {
      addBarcode(
        found,
        match[1],
        source,
        'Structured barcode field'
      );
    }
  }
}

function uniqueSources(results) {
  const seen = new Set();
  const output = [];

  for (const result of results) {
    if (!result.url || seen.has(result.url)) continue;
    seen.add(result.url);

    output.push({
      title: result.title || result.url,
      url: result.url,
      content: cleanText(result.content || ''),
      rawContent: cleanText(result.raw_content || ''),
      score: result.score || 0
    });
  }

  return output;
}

function tokenize(value) {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'from', 'this', 'that',
    'our', 'your', 'new', 'set', 'of', 'a', 'an', 'to',
    'in', 'on', 'by', 'at', 'is', 'are', 'product',
    'edition', 'item', 'official'
  ]);

  return cleanText(value)
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(word =>
      word.length > 1 &&
      !stop.has(word) &&
      !/^\d{1,2}$/.test(word)
    );
}

function similarity(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));

  if (!left.size || !right.size) return 0;

  let common = 0;

  for (const word of left) {
    if (right.has(word)) common++;
  }

  return common / Math.max(left.size, right.size);
}

function findProductTitle(page, results, fallback) {
  if (page?.data?.title) return page.data.title;

  const candidates = results
    .filter(r => r.title)
    .map(r => r.title)
    .filter(title =>
      !/search results|shopping|amazon\.com|target\.com/i.test(title)
    );

  return candidates[0] || fallback;
}

function resultText(results) {
  return results
    .map(r => `${r.title || ''}. ${r.content || ''}`)
    .join(' ');
}

function productComparison(amazon, marketplace, amazonResults, marketResults) {
  const aTitle = findProductTitle(
    amazon,
    amazonResults,
    'Amazon product'
  );

  const mTitle = findProductTitle(
    marketplace,
    marketResults,
    'Marketplace product'
  );

  const aBrand = amazon.data?.brand || '';
  const mBrand = marketplace.data?.brand || '';

  const aModel = amazon.data?.model || '';
  const mModel = marketplace.data?.model || '';

  const aText = [
    aTitle,
    amazon.data?.description || '',
    resultText(amazonResults)
  ].join(' ');

  const mText = [
    mTitle,
    marketplace.data?.description || '',
    resultText(marketResults)
  ].join(' ');

  const titleScore = similarity(aTitle, mTitle);
  const brandMatch = !!(
    aBrand &&
    mBrand &&
    aBrand.toLowerCase() === mBrand.toLowerCase()
  );

  const modelMatch = !!(
    aModel &&
    mModel &&
    aModel.toLowerCase() === mModel.toLowerCase()
  );

  const sharedFeatures = tokenize(aText)
    .filter(word => tokenize(mText).includes(word));

  const distinctShared = [...new Set(sharedFeatures)]
    .filter(word => word.length > 2)
    .slice(0, 12);

  let verdict = 'INCONCLUSIVE';
  let confidence = 'Low';
  let summary =
    'The available evidence is insufficient to determine whether these are the same product.';

  if (modelMatch || (brandMatch && titleScore >= 0.45)) {
    verdict = 'POTENTIAL MATCH';
    confidence = modelMatch ? 'High' : 'Moderate';
    summary =
      'The products show meaningful identity similarities. Their UPCs differ, so confirm the packaging, model and included items before treating them as identical.';
  } else if (titleScore >= 0.65) {
    verdict = 'POTENTIAL MATCH';
    confidence = 'Moderate';
    summary =
      'The product titles have substantial overlap. The different UPCs may indicate a packaging, bundle or regional variation, but this needs confirmation.';
  } else if (titleScore < 0.12 && aTitle !== 'Amazon product' && mTitle !== 'Marketplace product') {
    verdict = 'NOT A MATCH';
    confidence = 'Moderate';
    summary =
      'The available product titles show little meaningful overlap. The evidence suggests these are different products.';
  }

  return {
    verdict,
    confidence,
    summary,
    amazonTitle: aTitle,
    marketplaceTitle: mTitle,
    brandMatch,
    modelMatch,
    titleSimilarity: Math.round(titleScore * 100),
    sharedFeatures: distinctShared,
    amazonBrand: aBrand,
    marketplaceBrand: mBrand,
    amazonModel: aModel,
    marketplaceModel: mModel,
    amazonImage: amazon.data?.image || '',
    marketplaceImage: marketplace.data?.image || ''
  };
}

function formatBarcodeData(items) {
  return items.map(item => item.code);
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
        error: 'Enter a valid Amazon ASIN or full Amazon product URL.'
      });
    }

    if (secondaryType !== 'code' && !safeUrl(secondary.trim())) {
      return send(res, 400, {
        error: 'Enter a valid public marketplace product URL.'
      });
    }

    // Inspect the submitted pages first.
    const amazonPage = await inspectPage(amazonUrl);

    let marketplacePage;

    if (secondaryType === 'code') {
      const code = normalizeBarcode(secondary);

      if (!code || !validBarcode(code)) {
        return send(res, 400, {
          error: 'Enter a valid UPC/EAN/GTIN with a correct check digit.'
        });
      }

      const supplied = new Map();

      addBarcode(
        supplied,
        code,
        'User-supplied barcode',
        'Entered manually; not independently verified'
      );

      marketplacePage = {
        ok: true,
        data: {},
        barcodes: [...supplied.values()],
        reason: 'Barcode supplied by the user.'
      };
    } else {
      marketplacePage = await inspectPage(secondary.trim());
    }

    const amazonAsin = getAsin(amazonUrl);

    const amazonTitle =
      amazonPage.data.title || `Amazon ASIN ${amazonAsin}`;

    const marketTitle =
      marketplacePage.data.title ||
      (secondaryType === 'url' ? secondary.trim() : 'Marketplace product');

    const amazonFound = new Map();
    const marketFound = new Map();

    for (const item of amazonPage.barcodes) {
      addBarcode(
        amazonFound,
        item.code,
        item.sources[0],
        item.evidence[0]
      );
    }

    for (const item of marketplacePage.barcodes) {
      addBarcode(
        marketFound,
        item.code,
        item.sources[0],
        item.evidence[0]
      );
    }

    let amazonSearchResults = [];
    let marketSearchResults = [];
    let searchError = '';

    // Search the wider web when a key is configured.
    if (process.env.TAVILY_API_KEY) {
      const queries = [
        `Amazon ASIN ${amazonAsin} UPC EAN GTIN barcode product`,
        `"${amazonTitle}" UPC EAN GTIN barcode`,
        `"${marketTitle}" UPC EAN GTIN barcode`
      ];

      try {
        const searches = await Promise.all(
          queries.map(query => tavilySearch(query))
        );

        amazonSearchResults = [
          ...(searches[0].results || []),
          ...(searches[1].results || [])
        ];

        marketSearchResults = [
          ...(searches[1].results || []),
          ...(searches[2].results || [])
        ];

        extractSearchBarcodes(
          amazonSearchResults,
          amazonFound
        );

        extractSearchBarcodes(
          marketSearchResults,
          marketFound
        );
      } catch (error) {
        searchError = error.message || 'Web search failed.';
      }
    } else {
      searchError =
        'TAVILY_API_KEY is not configured in Vercel.';
    }

    const amazonCodes = [...amazonFound.values()];
    const marketCodes = [...marketFound.values()];

    const amazonData = {
      upcs: formatBarcodeData(amazonCodes),
      pageFetched: amazonPage.ok,
      note: amazonPage.reason
    };

    const marketplaceData = {
      upcs: formatBarcodeData(marketCodes),
      pageFetched: marketplacePage.ok,
      note: marketplacePage.reason
    };

    // Compare UPC-A with equivalent leading-zero EAN-13.
    const marketSet = new Set(
      marketCodes.map(item => canonical(item.code))
    );

    const matches = amazonCodes.filter(item =>
      marketSet.has(canonical(item.code))
    );

    if (matches.length) {
      const matched = chooseRandom(matches);

      return send(res, 200, {
        verdict: 'UPC MATCH',
        message: 'UPC MATCH',
        matchedUPC: matched.code,
        amazon: amazonData,
        marketplace: marketplaceData
      });
    }

    // Search failure is not proof that a barcode does not exist.
    if (searchError && (!amazonCodes.length || !marketCodes.length)) {
      return send(res, 200, {
        verdict: 'INCONCLUSIVE',
        kind: 'warning',
        message:
          'Web research could not be completed. A missing UPC has not been confirmed.',
        amazon: amazonData,
        marketplace: marketplaceData,
        details: [
          'Amazon page: ' + amazonPage.reason,
          'Marketplace page: ' + marketplacePage.reason,
          'Research service: ' + searchError
        ],
        note:
          'Check the Tavily API key and Vercel deployment. The app will not assume that an inaccessible barcode is missing.'
      });
    }

    // Both identifiers genuinely unavailable after available searches.
    if (!amazonCodes.length && !marketCodes.length) {
      return send(res, 200, {
        verdict: 'Both sites have no UPC',
        message: 'Both sites have no UPC',
        amazon: amazonData,
        marketplace: marketplaceData,
        details: [
          'No valid UPC/EAN/GTIN was found on the submitted pages or in the returned web-search evidence.'
        ],
        note:
          'This means no barcode was found in the available evidence, not that the manufacturer has never assigned one.'
      });
    }

    if (!amazonCodes.length) {
      return send(res, 200, {
        verdict: 'No UPC found in Amazon',
        message: 'No UPC found in Amazon',
        amazon: amazonData,
        marketplace: marketplaceData
      });
    }

    if (!marketCodes.length) {
      return send(res, 200, {
        verdict: 'No UPC found in Marketplace',
        message: 'No UPC found in Marketplace',
        amazon: amazonData,
        marketplace: marketplaceData
      });
    }

    // Different UPCs: research product identity instead of stopping.
    const comparison = productComparison(
      amazonPage,
      marketplacePage,
      amazonSearchResults,
      marketSearchResults
    );

    const selectedAmazon = chooseRandom(amazonCodes);
    const selectedMarket = chooseRandom(marketCodes);

    const allSources = uniqueSources([
      ...amazonSearchResults,
      ...marketSearchResults
    ]);

    const details = [
      'Amazon product: ' + comparison.amazonTitle,
      'Marketplace product: ' + comparison.marketplaceTitle,
      'Selected Amazon UPC/EAN/GTIN: ' + selectedAmazon.code,
      'Selected Marketplace UPC/EAN/GTIN: ' + selectedMarket.code,
      'Amazon identifiers found: ' + amazonCodes.map(x => x.code).join(', '),
      'Marketplace identifiers found: ' + marketCodes.map(x => x.code).join(', '),
      'Title similarity: ' + comparison.titleSimilarity + '%',
      'Brand match: ' + (comparison.brandMatch ? 'Yes' : 'Not confirmed'),
      'Model match: ' + (comparison.modelMatch ? 'Yes' : 'Not confirmed'),
      'Shared product terms: ' + (
        comparison.sharedFeatures.join(', ') || 'Not enough shared terms'
      ),
      'Confidence: ' + comparison.confidence,
      'General summary: ' + comparison.summary
    ];

    if (comparison.amazonBrand) {
      details.push('Amazon brand: ' + comparison.amazonBrand);
    }

    if (comparison.marketplaceBrand) {
      details.push('Marketplace brand: ' + comparison.marketplaceBrand);
    }

    if (comparison.amazonModel) {
      details.push('Amazon model: ' + comparison.amazonModel);
    }

    if (comparison.marketplaceModel) {
      details.push('Marketplace model: ' + comparison.marketplaceModel);
    }

    if (allSources.length) {
      details.push('Research sources:');

      for (const source of allSources.slice(0, 8)) {
        details.push(
          (source.title || 'Source') + ': ' + source.url
        );
      }
    }

    const otherAmazon = amazonCodes
      .filter(x => x.code !== selectedAmazon.code)
      .map(x => x.code);

    const otherMarket = marketCodes
      .filter(x => x.code !== selectedMarket.code)
      .map(x => x.code);

    return send(res, 200, {
      verdict: comparison.verdict,
      kind: 'warning',
      message: comparison.verdict,
      summary: comparison.summary,
      confidence: comparison.confidence,
      amazon: amazonData,
      marketplace: marketplaceData,
      selectedAmazonUPC: selectedAmazon.code,
      selectedMarketplaceUPC: selectedMarket.code,
      otherAmazonUPCs: otherAmazon,
      otherMarketplaceUPCs: otherMarket,
      comparison,
      sources: allSources.slice(0, 8).map(x => ({
        title: x.title,
        url: x.url
      })),
      details,
      note: searchError
        ? 'Some web research failed: ' + searchError
        : 'Product comparison is based on accessible page data and Tavily search results. Different UPCs alone do not prove that two products are different.'
    });

  } catch (error) {
    return send(res, 500, {
      error: 'An unexpected server error occurred.',
      details: error.message || 'Unknown error'
    });
  }
};
