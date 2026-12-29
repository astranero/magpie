// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
  salvageSpecs, fromJsonLd, dedupeRows, rowsToMarkdown, readJsonLdBlocks,
  fromJsonLdDescription, fromDomDescription,
} from '../spec-salvage';

// The reported case: a motorcycle listing whose spec data lives in div grids.
// Readability keeps the description paragraph and drops the grid, so the
// capture loses the year, mileage and engine size — the only part anyone wanted.

function docFrom(html: string): Document {
  const d = document.implementation.createHTMLDocument('t');
  d.body.innerHTML = html;
  return d;
}

describe('div grids — the shape Readability loses', () => {
  it('recovers repeated two-cell rows', () => {
    const doc = docFrom(`
      <div class="specs">
        <div class="row"><span class="k">Vuosimalli</span><span class="v">2019</span></div>
        <div class="row"><span class="k">Mittarilukema</span><span class="v">12 500 km</span></div>
        <div class="row"><span class="k">Moottori</span><span class="v">649 cm³</span></div>
        <div class="row"><span class="k">Väri</span><span class="v">Musta</span></div>
      </div>`);
    const md = salvageSpecs(doc);
    expect(md).toContain('Vuosimalli');
    expect(md).toContain('12 500 km');
    expect(md).toContain('649 cm³');
  });

  it('recovers a flat CSS-grid sequence with no row wrapper', () => {
    // label,value,label,value as direct siblings — nothing marks a "row".
    const doc = docFrom(`
      <div class="grid">
        <div>Vuosimalli</div><div>2019</div>
        <div>Mittarilukema</div><div>12 500 km</div>
        <div>Moottori</div><div>649 cm³</div>
      </div>`);
    const md = salvageSpecs(doc);
    expect(md).toContain('| Mittarilukema | 12 500 km |');
  });

  it('handles a value split across two cells (value + unit)', () => {
    // Requiring EXACTLY two cells per row missed whole tables: real markup
    // routinely splits "12 500" and "km" into separate elements.
    const doc = docFrom(`
      <div class="specs">
        <div class="row"><span>Mittarilukema</span><span>12 500</span><span>km</span></div>
        <div class="row"><span>Moottori</span><span>645</span><span>cm³</span></div>
        <div class="row"><span>Teho</span><span>49</span><span>kW</span></div>
      </div>`);
    const md = salvageSpecs(doc);
    expect(md).toContain('| Mittarilukema | 12 500 km |');
    expect(md).toContain('| Teho | 49 kW |');
  });

  it('needs at least three pairs — two stray sibling divs are not a spec table', () => {
    const doc = docFrom(`
      <div><div class="row"><span>Label</span><span>Value</span></div>
           <div class="row"><span>Other</span><span>Thing</span></div></div>`);
    expect(salvageSpecs(doc)).toBe('');
  });

  it('ignores navigation, forms and footers', () => {
    const doc = docFrom(`
      <nav>
        <div><span>Home</span><span>Etusivu</span></div>
        <div><span>Cars</span><span>Autot</span></div>
        <div><span>Bikes</span><span>Moottoripyörät</span></div>
      </nav>`);
    expect(salvageSpecs(doc)).toBe('');
  });

  it('does not treat prose paragraphs as cells', () => {
    const doc = docFrom(`
      <div>
        <div><span>Intro</span><span>This is a sentence. And a second one. And a third.</span></div>
        <div><span>More</span><span>Another sentence here. Followed by more text.</span></div>
        <div><span>Yet</span><span>Third block of prose. With several sentences. Really.</span></div>
      </div>`);
    expect(salvageSpecs(doc)).toBe('');
  });

  it('FILE-30-02: ignores non-leaf outer block wrappers and table sections while recovering inner grids cleanly', () => {
    const doc = docFrom(`
      <div class="page-cards">
        <div class="card">
          <div class="header"><h3>Engine</h3><span>Spec</span></div>
          <div class="body">
            <div class="row"><span>Displacement</span><span>649 cm³</span></div>
            <div class="row"><span>Power</span><span>49 kW</span></div>
            <div class="row"><span>Torque</span><span>62 Nm</span></div>
          </div>
        </div>
        <div class="card">
          <div class="header"><h3>Chassis</h3><span>Info</span></div>
          <div class="body"><p>Steel frame</p><p>ABS brakes</p></div>
        </div>
        <div class="card">
          <div class="header"><h3>History</h3><span>Log</span></div>
          <div class="body"><p>One owner</p><p>Full service</p></div>
        </div>
      </div>
      <table>
        <thead><tr><th>Col A</th><th>Col B</th></tr><tr><th>Sub A</th><th>Sub B</th></tr></thead>
        <tbody><tr><td>R1</td><td>V1</td></tr><tr><td>R2</td><td>V2</td></tr></tbody>
        <tfoot><tr><td>F1</td><td>FV1</td></tr><tr><td>F2</td><td>FV2</td></tr></tfoot>
      </table>`);
    const md = salvageSpecs(doc);
    expect(md).toContain('| Displacement | 649 cm³ |');
    expect(md).toContain('| Power | 49 kW |');
    expect(md).toContain('| Torque | 62 Nm |');
    // Must not concatenate multi-child subtrees or thead/tbody/tfoot rows into bogus pairs
    expect(md).not.toContain('Engine Spec');
    expect(md).not.toContain('Col A Col B');
    expect(md).not.toContain('R1 V1');
  });

  it('FILE-30-02: does not double-extract when a spec grid sits inside a wrapper container', () => {
    const doc = docFrom(`
      <section class="outer">
        <div class="specs">
          <div class="row"><span>A</span><span>1</span></div>
          <div class="row"><span>B</span><span>2</span></div>
          <div class="row"><span>C</span><span>3</span></div>
        </div>
        <div class="specs-2">
          <div class="row"><span>D</span><span>4</span></div>
          <div class="row"><span>E</span><span>5</span></div>
          <div class="row"><span>F</span><span>6</span></div>
        </div>
        <div class="specs-3">
          <div class="row"><span>G</span><span>7</span></div>
          <div class="row"><span>H</span><span>8</span></div>
          <div class="row"><span>I</span><span>9</span></div>
        </div>
      </section>`);
    const md = salvageSpecs(doc);
    expect(md).toContain('| A | 1 |');
    expect(md).toContain('| D | 4 |');
    expect(md).toContain('| G | 7 |');
    expect(md).not.toContain('A 1');
  });
});

describe('real markup from the reported page (nettimoto listing)', () => {
  // Copied from the live page. The spec pairs sit TWO levels down: a layout
  // wrapper holds one .vehicle-info-box, which holds the label and the value.
  // Checking the wrapper's cell count sees ONE child, so the whole table was
  // invisible — that is what unwrap() fixes.
  const REAL = `
    <div class="grid-x cell vehicle-all-info__info-wrap technical-information">
      <div class="grid-x cell vehicle-all-info__details vehicle-all-info__details-odd-even">
        <div class="vehicle-info-box">
          <div class="vehicle-info-box__vehicle-info">Rekisterinumero</div>
          <div class="vehicle-info-box__vehicle-det">
                                  GA-269
                          </div>
        </div>
      </div>
      <div class="grid-x cell vehicle-all-info__details vehicle-all-info__details-odd-even">
        <div class="vehicle-info-box">
          <div class="vehicle-info-box__vehicle-info">Mittarilukema</div>
          <div class="vehicle-info-box__vehicle-det">71 000 km</div>
        </div>
      </div>
      <div class="grid-x cell vehicle-all-info__details vehicle-all-info__details-odd-even">
        <div class="vehicle-info-box">
          <div class="vehicle-info-box__vehicle-info">Moottori</div>
          <div class="vehicle-info-box__vehicle-det">650 cm³, 4-tahti</div>
        </div>
      </div>
      <div class="grid-x cell vehicle-all-info__details vehicle-all-info__details-odd-even">
        <div class="vehicle-info-box">
          <div class="vehicle-info-box__vehicle-info">Vuosimalli</div>
          <div class="vehicle-info-box__vehicle-det">2006</div>
        </div>
      </div>
      <div class="grid-x cell vehicle-all-info__details vehicle-all-info__details-odd-even">
        <div class="vehicle-info-box">
          <div class="vehicle-info-box__vehicle-info">Väri</div>
          <div class="vehicle-info-box__vehicle-det">Sininen</div>
        </div>
      </div>
    </div>`;

  it('recovers the pairs through the layout wrapper', () => {
    const md = salvageSpecs(docFrom(REAL));
    expect(md).toContain('| Mittarilukema | 71 000 km |');
    expect(md).toContain('| Vuosimalli | 2006 |');
    expect(md).toContain('| Moottori | 650 cm³, 4-tahti |');
    expect(md).toContain('| Väri | Sininen |');
  });

  it('collapses the template whitespace around a value', () => {
    // The live page indents values across several lines inside the div.
    expect(salvageSpecs(docFrom(REAL))).toContain('| Rekisterinumero | GA-269 |');
  });
});

describe('definition lists', () => {
  it('pairs dt with dd', () => {
    const doc = docFrom(`
      <dl><dt>Vuosimalli</dt><dd>2019</dd>
          <dt>Moottori</dt><dd>649 cm³</dd>
          <dt>Väri</dt><dd>Musta</dd></dl>`);
    const md = salvageSpecs(doc);
    expect(md).toContain('| Vuosimalli | 2019 |');
    expect(md).toContain('| Väri | Musta |');
  });

  it('FILE-30-03: recovers HTML5 <div>-grouped <dl> pairs and skips prose/oversized <dd> values', () => {
    const huge = 'X'.repeat(250);
    const doc = docFrom(`
      <dl>
        <div><dt>Year</dt><dd>2022</dd></div>
        <div><dt>Mileage</dt><dd>14 000 km</dd></div>
        <div><dt>Prose</dt><dd>First sentence here. Second sentence here. Third sentence here.</dd></div>
        <div><dt>Oversized</dt><dd>${huge}</dd></div>
      </dl>`);
    const md = salvageSpecs(doc);
    expect(md).toContain('| Year | 2022 |');
    expect(md).toContain('| Mileage | 14 000 km |');
    expect(md).not.toContain('First sentence here');
    expect(md).not.toContain(huge);
  });
});

describe('JSON-LD', () => {
  it('flattens scalar fields from a listing', () => {
    const rows = fromJsonLd([JSON.stringify({
      '@context': 'https://schema.org', '@type': 'Product',
      name: 'Kawasaki Z650', modelDate: '2019', color: 'Musta',
      offers: { '@type': 'Offer', price: '5990', priceCurrency: 'EUR' },
    })]);
    const byLabel = Object.fromEntries(rows.map(r => [r.label, r.value]));
    expect(byLabel.name).toBe('Kawasaki Z650');
    expect(byLabel.modelDate).toBe('2019');
    expect(byLabel.price).toBe('5990');   // one level of nesting is followed
  });

  it('descends into @graph — the wrapper real sites use', () => {
    // Skipping @graph as a plain `@`-key threw away the whole payload, which is
    // why a nettimoto-style listing salvaged nothing at all.
    const rows = fromJsonLd([JSON.stringify({
      '@context': 'https://schema.org',
      '@graph': [
        { '@type': 'Organization', name: 'Nettimoto' },
        { '@type': 'Product', name: 'Suzuki DL 650 V-Strom', modelDate: '2018' },
      ],
    })]);
    const byLabel = Object.fromEntries(rows.map(r => [r.label, r.value]));
    expect(byLabel.modelDate).toBe('2018');
  });

  it('survives a malformed block rather than failing the capture', () => {
    expect(() => fromJsonLd(['{not json', '{"a":"b"}'])).not.toThrow();
    expect(fromJsonLd(['{not json', '{"a":"b"}'])).toEqual([{ label: 'a', value: 'b' }]);
  });

  it('is read from the document before scripts are stripped', () => {
    const doc = docFrom(`<script type="application/ld+json">{"a":1}</script>`);
    expect(readJsonLdBlocks(doc)).toEqual(['{"a":1}']);
  });
});

describe('free-text description — the prose Readability drops beside a spec grid', () => {
  const long = 'Erittäin siisti ja hyvin huollettu V-Strom. ' + 'Ajettu vain kesäisin, aina sisällä säilytetty. '.repeat(6);

  it('recovers the description from JSON-LD, past the cell length cap', () => {
    const desc = fromJsonLdDescription([JSON.stringify({
      '@graph': [{ '@type': 'Product', name: 'V-Strom', description: long }],
    })]);
    expect(desc).toContain('hyvin huollettu');
    expect(desc.length).toBeGreaterThan(200); // would have been rejected as a spec cell
  });

  it('recovers the seller note from real nettimoto markup (short + full note, no doubling)', () => {
    const desc = 'Sisäänajettu V-Strom seuraavalle seikkailijalle. Säilytetty talvet sisällä ja pysynyt hyvässä kunnossa. Uusitut renkaat ja akku. Tiedossa oleva vika: pitkät valot eivät jää päälle.';
    const root = docFrom(`<div id="noteSection" class="technical-information word-wrap"><div class="block-row vehicle-all-info__details_paragraph"><div id="shortNote" class="short-note-disc"><p>${desc}</p></div><div id="fullNote" class="full-note-disc"><p>${desc}</p></div></div></div>`);
    const d = fromDomDescription(root);
    expect(d).toContain('hyvässä kunnossa');
    expect(d).toContain('Tiedossa oleva vika');
    // Not the doubled short+full concatenation — one copy only.
    expect((d.match(/Sisäänajettu V-Strom/g) || []).length).toBe(1);
  });

  it('recovers a listing description from a class container (nettimoto ilmoitusteksti)', () => {
    const long = 'Erittäin siisti V-Strom, aina sisällä säilytetty ja hyvin huollettu. ' + 'Uudet renkaat ja ketjut. '.repeat(6);
    const root = docFrom(`<div class="ilmoitusteksti-body">${long}</div><nav class="menu-description">Osta Myy</nav>`);
    const d = fromDomDescription(root);
    expect(d).toContain('hyvin huollettu');
  });

  it('recovers the description from schema.org microdata in the DOM', () => {
    const doc = docFrom(`<div itemprop="description">${long}</div>`);
    expect(fromDomDescription(doc)).toContain('V-Strom');
  });

  it('appends a ## Description block from salvageSpecs', () => {
    const doc = docFrom(`<div itemprop="description">${long}</div>`);
    const md = salvageSpecs(doc, []);
    expect(md).toContain('## Description');
    expect(md).toContain('hyvin huollettu');
  });

  it('does not duplicate a description Readability already captured', () => {
    const doc = docFrom(`<div itemprop="description">${long}</div>`);
    const md = salvageSpecs(doc, [], { existingMarkdown: long });
    expect(md).not.toContain('## Description');
  });

  it('ignores a short blurb — that is not the missing prose', () => {
    const md = salvageSpecs(docFrom('<div itemprop="description">Nice bike.</div>'), []);
    expect(md).not.toContain('## Description');
  });

  it('FILE-30-04: excludes description selectors inside footer, nav, header, and form regions', () => {
    const boilerplate = 'We use essential and analytics cookies to personalize ads and measure site traffic. '.repeat(8);
    const doc = docFrom(`
      <header id="header-description">${boilerplate}</header>
      <nav class="site-description">${boilerplate}</nav>
      <form id="cookie-description"><p>${boilerplate}</p></form>
      <footer class="site-description">${boilerplate}</footer>
      <div itemprop="description">${long}</div>`);
    expect(fromDomDescription(doc)).toBe(long.trim());
    // When only skipped regions match, returns empty string
    const onlySkipped = docFrom(`<footer class="site-description">${boilerplate}</footer><form id="cookie-description">${boilerplate}</form>`);
    expect(fromDomDescription(onlySkipped)).toBe('');
  });

  it('FILE-30-05: deduplicates description even when existingMarkdown has Turndown inline formatting', () => {
    const plain = 'Erittäin siisti ja hyvin huollettu V-Strom (2019). ' + 'Ajettu vain kesäisin, aina sisällä säilytetty. '.repeat(6);
    const formatted = 'Erittäin **siisti** ja [hyvin huollettu](https://example.com) _V-Strom_ \\(2019\\)\\. '
      + 'Ajettu vain kesäisin, aina sisällä säilytetty. '.repeat(6);
    const doc = docFrom(`<div itemprop="description">${plain}</div>`);
    const md = salvageSpecs(doc, [], { existingMarkdown: formatted });
    expect(md).not.toContain('## Description');
  });
});

describe('dedupe against what Readability already kept', () => {
  it('drops a row whose label and value are both in the extracted markdown', () => {
    const rows = [{ label: 'Vuosimalli', value: '2019' }, { label: 'Moottori', value: '649 cm³' }];
    const kept = dedupeRows(rows, 'The Vuosimalli is 2019 according to the seller.');
    expect(kept).toEqual([{ label: 'Moottori', value: '649 cm³' }]);
  });

  it('keeps a row when only one half appears — a coincidental word match', () => {
    const rows = [{ label: 'Väri', value: 'Musta' }];
    expect(dedupeRows(rows, 'Väri is discussed but the value is not stated')).toHaveLength(1);
  });

  it('removes exact duplicates found by two different strategies', () => {
    const rows = [{ label: 'A', value: 'B' }, { label: 'a', value: 'b' }];
    expect(dedupeRows(rows)).toHaveLength(1);
  });
});

describe('rowsToMarkdown', () => {
  it('escapes pipes so a cell cannot break the table', () => {
    expect(rowsToMarkdown([{ label: 'A|B', value: 'C|D' }])).toContain('| A\\|B | C\\|D |');
  });

  it('emits nothing for no rows, so nothing is appended', () => {
    expect(rowsToMarkdown([])).toBe('');
  });
});

describe('caps', () => {
  it('bounds the number of rows a pathological page can contribute', () => {
    const cells = Array.from({ length: 400 }, (_, i) => `<div>K${i}</div><div>V${i}</div>`).join('');
    const doc = docFrom(`<div class="grid">${cells}</div>`);
    const md = salvageSpecs(doc, [], { maxRows: 10 });
    expect((md.match(/\n\| /g) || []).length).toBeLessThanOrEqual(12); // 10 rows + header
  });
});
