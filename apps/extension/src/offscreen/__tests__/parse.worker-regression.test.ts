import { describe, it, expect } from 'vitest';
import { prestripHtml } from '../offscreen-helpers';
import { extract } from '../parse.worker';

describe('parse.worker regression tests (FILE-76-1 & XC-09-01)', () => {
  it('recovers full body via applyCoverageFallback when Readability drops a large section', () => {
    // Build a page > 4000 chars where Readability picks only the short <article>
    // (< 12% of page text) and drops a huge non-prose data section. Before the fix,
    // Readability mutated `parsed.body` in place so `turndown(parsed.body)` inside
    // applyCoverageFallback saw an emptied body and failed to recover the dropped content.
    const droppedItems = Array.from(
      { length: 60 },
      (_, i) => `<div><span>Metric Item ${i + 1}:</span> <span>Measured latency value ${100 + i} milliseconds across cluster node ${i + 1} with steady throughput and verified checksum.</span></div>`,
    ).join('\n');

    const html = `
      <!doctype html>
      <html>
        <head><title>Benchmark Report</title></head>
        <body>
          <article>
            <h1>Benchmark Report</h1>
            <p>Short executive summary paragraph explaining that the full benchmark table appears below for engineering review.</p>
          </article>
          <section class="sidebar-widget" id="data-grid">
            ${droppedItems}
          </section>
        </body>
      </html>
    `;

    const res = extract(prestripHtml(html), 'https://example.com/benchmark');
    expect(res.markdown).toContain('Metric Item 1');
    expect(res.markdown).toContain('Metric Item 60');
    expect(res.markdown.length).toBeGreaterThan(2500);
  });

  it('salvages JSON-LD structured data and DOM spec grids/description even after Readability mutates parsed DOM', () => {
    const sellerDescription =
      'Well-maintained touring motorcycle with complete dealership service history, recent valve clearance check, new chain and sprockets, heated grips, aluminum panniers, and fresh tires ready for long-distance riding across Europe.';

    const rawHtml = `
      <!doctype html>
      <html>
        <head>
          <title>2021 Yamaha Tenere 700 Listing</title>
          <script>console.log("tracking script should be stripped");</script>
          <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@type": "Vehicle",
              "brand": "Yamaha",
              "modelDate": "2021",
              "priceCurrency": "EUR",
              "price": "9850",
              "description": "${sellerDescription}"
            }
          </script>
        </head>
        <body>
          <main>
            <article>
              <h1>2021 Yamaha Tenere 700</h1>
              <p>This adventure motorcycle has been stored indoors every winter and used primarily for weekend gravel touring. All maintenance intervals were documented by an authorized shop and every consumable part is in great shape.</p>
              <p>Contact the seller in Tampere to arrange a viewing and test ride. Financing and trade-in options can be discussed directly with the owner during the inspection.</p>
            </article>
            <aside class="spec-panel">
              <dl>
                <dt>Mileage</dt><dd>18 400 km</dd>
                <dt>Displacement</dt><dd>689 cc</dd>
                <dt>Transmission</dt><dd>6-speed manual</dd>
              </dl>
              <div class="spec-grid">
                <div><span>Fuel type</span><span>Petrol</span></div>
                <div><span>Power</span><span>54 kW</span></div>
                <div><span>Location</span><span>Tampere</span></div>
              </div>
            </aside>
          </main>
        </body>
      </html>
    `;

    // Run through the FULL offscreen -> parse.worker pipeline: prestripHtml + extract!
    const stripped = prestripHtml(rawHtml);
    const res = extract(stripped, 'https://example.com/listings/tenere-700');

    // Executable script was stripped and JSON-LD raw braces did not leak into prose.
    expect(res.markdown).not.toContain('tracking script');
    expect(res.markdown).not.toContain('"@context"');

    // Salvaged JSON-LD fields survived BOTH prestripHtml AND Readability mutation!
    expect(res.markdown).toContain('## Details');
    expect(res.markdown).toContain('9850');
    expect(res.markdown).toContain('EUR');

    // Salvaged DOM spec list & div grid survived Readability mutation!
    expect(res.markdown).toContain('18 400 km');
    expect(res.markdown).toContain('689 cc');
    expect(res.markdown).toContain('54 kW');

    // Salvaged long seller description survived!
    expect(res.markdown).toContain('## Description');
    expect(res.markdown).toContain('complete dealership service history');
  });

  it('XC-09-03: resolves relative links and images via documentURI/baseURI in linkedom', () => {
    const html = `
      <!doctype html>
      <html>
        <head><title>Relative Links Article</title></head>
        <body>
          <article>
            <h1>Relative Links Article</h1>
            <p>Read the <a href="/docs/architecture">architecture guide</a> and check the <a href="appendix.html">local appendix</a> for complete details on how extraction resolves URLs cleanly.</p>
            <p>Here is an inline diagram showing the pipeline stages: <img src="../assets/diagram.png" alt="Pipeline diagram" />.</p>
          </article>
        </body>
      </html>
    `;

    const res = extract(html, 'https://example.com/blog/2026/post.html');
    expect(res.markdown).toContain('https://example.com/docs/architecture');
    expect(res.markdown).toContain('https://example.com/blog/2026/appendix.html');
    expect(res.markdown).toContain('https://example.com/blog/assets/diagram.png');
  });

  it('XC-09-03: extracts content, title, JSON-LD, and relative URLs when <body> tag is omitted', () => {
    const fragment = `
      <article>
        <h1>Fragment Guide</h1>
        <p>This HTML fragment omits the body wrapper completely, yet still contains important technical documentation and a <a href="/guide/start">getting started link</a> for readers.</p>
      </article>
    `;
    const fragRes = extract(fragment, 'https://docs.example.org/intro');
    expect(fragRes.markdown).toContain('Fragment Guide');
    expect(fragRes.markdown).toContain('important technical documentation');
    expect(fragRes.markdown).toContain('https://docs.example.org/guide/start');
    expect(fragRes.wordCount).toBeGreaterThan(15);

    const headWithoutBody = `
      <html>
        <head>
          <title>Head Without Body Page</title>
          <script type="application/ld+json">{"@type":"Product","brand":"Acme","price":"499","priceCurrency":"USD"}</script>
        </head>
        <main>
          <article>
            <h1>Head Without Body Page</h1>
            <p>Many malformed pages close head and emit markup directly inside html without a body tag. See <a href="specs.html">full specs</a> for additional measurements and hardware verification details.</p>
          </article>
        </main>
      </html>
    `;
    const noBodyRes = extract(headWithoutBody, 'https://shop.example.org/items/widget');
    expect(noBodyRes.title).toBe('Head Without Body Page');
    expect(noBodyRes.markdown).toContain('malformed pages close head');
    expect(noBodyRes.markdown).toContain('https://shop.example.org/items/specs.html');
    expect(noBodyRes.markdown).toContain('499');
  });
});
