// S2 de la auditoría de seguridad: una plantilla de etiqueta guardada por la API con valores
// preparados no puede meter HTML ni scripts en la vista previa ni en la impresión.
import { createElement } from 'react';
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LabelPreview } from '@/components/labels/LabelPreview';
import {
  DEFAULT_LABEL_CONFIG, LABEL_PRINT_SANDBOX, labelStyles, normalizeLabelConfig, printLabels, renderLabel, renderLabelPages,
  type LabelConfig, type LabelData,
} from '@/lib/labels';

const zueco: LabelData = {
  name: 'Zueco Bolonia', color: 'Negro', size: '38', price: 89, sku: 'TFW23ZU000NE38', barcode: '4006381333931',
};

const XSS = '"><img src=x onerror=alert(document.cookie)>';
const CSS_XSS = 'portrait}</style><script>alert(1)</script><style>';

/** Plantilla como la guardaría un atacante por la API: cada valor de estilo, con una carga. */
const malicious = {
  version: 1,
  sheet: {
    mode: CSS_XSS,
    orientation: CSS_XSS,
    rows: '8;}</style><script>alert(1)</script>',
    cols: { toString: () => '<script>' },
    pageMarginsMm: { top: XSS, right: '5', bottom: -20, left: 1e9 },
    rollWidthMm: CSS_XSS,
    rollHeightMm: 'Infinity',
    paddingMm: '3mm;background:url(javascript:alert(1))',
    border: '<b>',
  },
  fields: [
    { id: XSS, kind: 'name', fontSize: `10pt;}${XSS}`, align: XSS, bold: 'sí', prefix: '<script>alert(1)</script>' },
    { id: 'size', kind: 'size', fontSize: 18, align: 'center', bold: true, prefix: 'Talla' },
    { kind: '<script>', text: 'no debe salir' },
    { kind: 'barcode', barcodePosition: XSS, barcodeSizeMm: `9mm">${XSS}`, barcodeNumbers: 'sí' },
    'texto suelto',
    null,
  ],
};

/** Ninguna carga ha llegado al HTML como marcado ejecutable (`styleBlocks`: hojas de estilo propias del documento). */
function expectNoMarkup(html: string, styleBlocks = 0) {
  expect(html).not.toMatch(/<script/i);
  expect(html).not.toMatch(/<img/i);
  expect(html.match(/<\/style/gi) ?? []).toHaveLength(styleBlocks);
  expect(html).not.toMatch(/onerror\s*=/i);
  expect(html).not.toMatch(/javascript:/i);
}

describe('etiquetas · plantillas con valores maliciosos (S2)', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('normaliza cada valor de estilo a una lista cerrada o a un número acotado', () => {
    const c = normalizeLabelConfig(malicious);
    expect(c.sheet).toEqual({
      mode: 'sheet',
      orientation: 'portrait',
      rows: 8,
      cols: 3,
      pageMarginsMm: { top: 0, right: 5, bottom: 0, left: 100 },
      rollWidthMm: 50,
      rollHeightMm: 30,
      paddingMm: 3,
      border: false,
    });
    expect(c.fields.map((f) => f.kind)).toEqual(['name', 'size', 'barcode']);
    const [name, size, barcode] = c.fields;
    expect(name).toMatchObject({ fontSize: 10, align: 'left', bold: false, prefix: '<script>alert(1)</script>' });
    expect(name.id).toMatch(/^name-[a-z0-9]+$/);
    expect(size).toMatchObject({ id: 'size', fontSize: 18, align: 'center', bold: true, prefix: 'Talla' });
    expect(barcode).toMatchObject({ barcodePosition: 'right', barcodeSizeMm: 0, barcodeNumbers: true });
  });

  it('el HTML y el CSS de la etiqueta no llevan ninguna carga, aunque la configuración llegue sin normalizar', () => {
    const raw = malicious as unknown as LabelConfig;
    const html = renderLabel(raw, zueco, 21);
    expectNoMarkup(html);
    // El prefijo es texto: sale escapado, no como etiqueta.
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Zueco Bolonia');
    expect(html).toContain('text-align:left');
    expectNoMarkup(renderLabelPages(raw, [zueco, null, zueco], 21));
    const css = labelStyles(raw);
    expect(css).not.toMatch(/[<>]/);
    expect(css).toContain('@page{size:A4 portrait;margin:0}');
  });

  it('un diseño legítimo no cambia al normalizarlo', () => {
    expect(normalizeLabelConfig(DEFAULT_LABEL_CONFIG)).toEqual(DEFAULT_LABEL_CONFIG);
    const rollo: LabelConfig = {
      ...DEFAULT_LABEL_CONFIG,
      sheet: { ...DEFAULT_LABEL_CONFIG.sheet, mode: 'roll', orientation: 'landscape', rollWidthMm: 62.5, rollHeightMm: 29, border: true },
    };
    expect(normalizeLabelConfig(rollo)).toEqual(rollo);
  });

  it('limita el número de campos y el largo de los textos', () => {
    const c = normalizeLabelConfig({ fields: Array.from({ length: 100 }, () => ({ kind: 'text', text: 'x'.repeat(5000) })) });
    expect(c.fields).toHaveLength(30);
    expect(c.fields[0].text).toHaveLength(200);
  });

  it('la vista previa va en un iframe sin scripts', () => {
    const { container } = render(createElement(LabelPreview, { config: malicious as unknown as LabelConfig, data: zueco, taxRate: 21 }));
    const iframe = container.querySelector('iframe')!;
    expect(iframe.getAttribute('sandbox')).toBe('');
    expectNoMarkup(iframe.getAttribute('srcdoc') ?? '', 1);
  });

  it('la impresión usa un iframe sin scripts que la app puede escribir e imprimir', () => {
    vi.useFakeTimers();
    let inserted: HTMLIFrameElement | null = null;
    let sandboxAtInsert: string | null = null;
    const append = document.body.appendChild.bind(document.body);
    vi.spyOn(document.body, 'appendChild').mockImplementation(<T extends Node>(node: T): T => {
      if (node instanceof HTMLIFrameElement) {
        inserted = node;
        sandboxAtInsert = node.getAttribute('sandbox');
      }
      return append(node);
    });

    printLabels(malicious as unknown as LabelConfig, [zueco], 21);

    expect(sandboxAtInsert).toBe(LABEL_PRINT_SANDBOX);
    expect(LABEL_PRINT_SANDBOX.split(' ')).not.toContain('allow-scripts');
    expect(LABEL_PRINT_SANDBOX.split(' ')).toEqual(expect.arrayContaining(['allow-same-origin', 'allow-modals']));
    expectNoMarkup(inserted!.contentDocument!.documentElement.outerHTML, 1);
  });
});
