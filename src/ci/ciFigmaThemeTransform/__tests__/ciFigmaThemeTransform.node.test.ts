import {
  mkdtemp,
  pathExists,
  readFile,
  readJSONSync,
  remove,
  writeFile,
} from 'fs-extra';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  type ThemeExport,
  buildFontFace,
  buildTarget,
  buildTokenIndex,
  filterTokens,
  formatCss,
  generateTheme,
  getFirstFontFamily,
  getResolvedValue,
  getTargetModes,
  renameAlphaVar,
  resolveDeclarationValue,
  resolveTokenValue,
  withUnit,
} from '../ciFigmaThemeTransform';

const ROOT = join(__dirname, '..');
const MOCK_TOKENS = join(ROOT, '__mocks__', 'figmaExportNew');
const TOKENS_FILE = join(MOCK_TOKENS, 'consta-neo.new.tokens.json');

const themeExport = readJSONSync(TOKENS_FILE) as ThemeExport;
const tokenIndex = buildTokenIndex(themeExport.collections);
const targets = themeExport.exports!.css!.targets!;

describe('renameAlphaVar', () => {
  it('переименовывает --alpha-N в --color-alpha-N', () => {
    expect(renameAlphaVar('--alpha-6')).toBe('--color-alpha-6');
    expect(renameAlphaVar('--color-scale-accent-500')).toBe(
      '--color-scale-accent-500',
    );
  });
});

describe('withUnit', () => {
  it('подставляет unit после значения', () => {
    expect(withUnit(14, 'px')).toBe('14px');
    expect(withUnit(8, '%')).toBe('8%');
    expect(withUnit(1.6, 'em')).toBe('1.6em');
  });

  it('без unit возвращает значение как есть', () => {
    expect(withUnit(400, null)).toBe('400');
    expect(withUnit('#FFFFFF', undefined)).toBe('#FFFFFF');
  });

  it('пустое значение даёт пустую строку', () => {
    expect(withUnit(undefined, 'px')).toBe('');
    expect(withUnit(null, 'px')).toBe('');
  });
});

describe('getFirstFontFamily', () => {
  it('берёт первое семейство и снимает кавычки', () => {
    expect(getFirstFontFamily("'Inter', -apple-system, sans-serif")).toBe(
      'Inter',
    );
    expect(getFirstFontFamily('source-code-pro, Menlo, monospace')).toBe(
      'source-code-pro',
    );
    expect(getFirstFontFamily('"Source Code Pro"')).toBe('Source Code Pro');
  });

  it('возвращает null для пустого значения и var()', () => {
    expect(getFirstFontFamily('')).toBeNull();
    expect(getFirstFontFamily('var(--font-primary)')).toBeNull();
  });
});

describe('formatCss', () => {
  it('формирует блок селектора с отсортированными объявлениями', () => {
    expect(
      formatCss('.Theme_space_gpnDefault', {
        '--space-m': '16px',
        '--space-2xs': '4px',
      }),
    ).toBe(`.Theme_space_gpnDefault{
--space-2xs: 4px;
--space-m: 16px;
}`);
  });
});

describe('getResolvedValue', () => {
  it('возвращает resolvedValue токена для режима', () => {
    const token =
      themeExport.collections['semantic-typography'].tokens[
        'typography/body/font-size'
      ];
    expect(getResolvedValue(token, 's')).toBe(14);
    expect(getResolvedValue(token, 'l')).toBe(18);
  });
});

describe('getTargetModes', () => {
  it('берёт режимы из modifiers по modifier-у target-а', () => {
    expect(
      getTargetModes(targets['color-gpnDefault'], themeExport.modifiers),
    ).toEqual({ 'primitives': 'default', 'semantic-color': 'light' });
    expect(
      getTargetModes(targets['color-gpnDark'], themeExport.modifiers),
    ).toEqual({ 'primitives': 'default', 'semantic-color': 'dark' });
  });

  it('использует target.modes, если modifier-а нет (base)', () => {
    expect(getTargetModes(targets.base, themeExport.modifiers)).toEqual({
      primitives: 'default',
    });
  });
});

describe('filterTokens', () => {
  it('include.all возвращает все токены', () => {
    const all = filterTokens(themeExport.collections['semantic-color'], {
      all: true,
    });
    expect(all.length).toBe(
      Object.keys(themeExport.collections['semantic-color'].tokens).length,
    );
  });

  it('include.prefix фильтрует по префиксу ключа', () => {
    const alpha = filterTokens(themeExport.collections.primitives, {
      prefix: 'alpha/',
    });
    expect(alpha.length).toBeGreaterThan(0);
    alpha.forEach(([key]) => expect(key.startsWith('alpha/')).toBe(true));
  });
});

describe('resolveTokenValue', () => {
  it('цвет без alpha инлайнит resolvedValue примитива (hex)', () => {
    const token =
      themeExport.collections['semantic-color'].tokens['color/bg/default'];
    expect(resolveTokenValue(token, 'light', tokenIndex)).toBe('#FFFFFF');
  });

  it('цвет с alphaReference использует relative-rgb и var(--color-alpha-N)', () => {
    const token =
      themeExport.collections['semantic-color'].tokens['color/bg/ghost'];
    expect(resolveTokenValue(token, 'light', tokenIndex)).toBe(
      'rgb(from #000000 r g b / var(--color-alpha-8))',
    );
  });

  it('ссылка semantic->semantic превращается в var(--…)', () => {
    const token =
      themeExport.collections['semantic-color'].tokens[
        'color/control-ghost/bg-border'
      ];
    expect(resolveTokenValue(token, 'light', tokenIndex)).toBe(
      'var(--color-control-bg-border-default)',
    );
  });

  it('dimension примитива инлайнится с unit токена', () => {
    const token =
      themeExport.collections['semantic-metrics'].tokens['control/height/m'];
    expect(resolveTokenValue(token, 'default', tokenIndex)).toBe('40px');
  });

  it('string при stringFormat=quoted берётся в кавычки', () => {
    const token =
      themeExport.collections['semantic-typography'].tokens[
        'typography/body/font-family'
      ];
    expect(resolveTokenValue(token, 'm', tokenIndex, 'quoted')).toBe('"Inter"');
  });

  it('alpha-примитив выводится с unit %', () => {
    const token = themeExport.collections.primitives.tokens['alpha/8'];
    expect(resolveTokenValue(token, 'default', tokenIndex)).toBe('8%');
  });
});

describe('resolveDeclarationValue', () => {
  it('emit:var превращается в var(--…)', () => {
    const decl = targets['color-gpnDefault'].declarations[0];
    expect(resolveDeclarationValue(decl, tokenIndex)).toBe(
      'var(--color-border-default)',
    );
  });

  it('emit:resolved инлайнит resolvedValue (шрифтовой стек)', () => {
    const decl = targets['font-gpnDefault'].declarations.find(
      (d) => d.name === '--font-primary',
    )!;
    expect(resolveDeclarationValue(decl, tokenIndex)).toContain("'Inter'");
    expect(resolveDeclarationValue(decl, tokenIndex)).toContain(
      '-apple-system',
    );
  });

  it('compose:shadow собирает box-shadow из слоёв через var()', () => {
    const decl = targets['shadow-gpnDefault'].declarations.find(
      (d) => d.name === '--shadow-group',
    )!;
    const value = resolveDeclarationValue(decl, tokenIndex);
    expect(value).toContain('var(--shadow-group-1-offset-x)');
    expect(value).toContain('var(--shadow-group-1-blur)');
    expect(value).toContain('var(--color-shadow-group-1)');
    expect(value).toContain(', ');
  });
});

describe('buildTarget (color)', () => {
  it('выводит alpha-коллекцию с переименованием и инлайнит примитивы', () => {
    const built = buildTarget(
      targets['color-gpnDefault'],
      themeExport,
      tokenIndex,
    );
    expect(built.declarations['--color-alpha-8']).toBe('8%');
    // Переменные набора primitives (кроме alpha) в CSS не выводятся.
    expect(built.declarations['--color-scale-neutral-1300']).toBeUndefined();
    expect(built.declarations['--color-bg-ghost']).toBe(
      'rgb(from #000000 r g b / var(--color-alpha-8))',
    );
    expect(built.declarations['--color-bg-border']).toBe(
      'var(--color-border-default)',
    );
    expect(built.fontFamilies.size).toBe(0);
  });

  it('для typography собирает семейства шрифтов', () => {
    const built = buildTarget(targets['typography-m'], themeExport, tokenIndex);
    expect(built.declarations['--typography-body-font-size']).toBe('16px');
    expect(built.declarations['--typography-body-font-family']).toBe('"Inter"');
    expect(built.fontFamilies.has('Inter')).toBe(true);
    expect(built.fontFamilies.has('Source Code Pro')).toBe(true);
  });
});

describe('buildFontFace', () => {
  it('ставит woff2 первым и формирует src', () => {
    const block = buildFontFace('Inter', 400, [
      { name: 'Inter-400.woff', sourcePath: '/x/Inter-400.woff' },
      { name: 'Inter-400.woff2', sourcePath: '/x/Inter-400.woff2' },
    ]);

    expect(block).toBe(`@font-face {
  font-family: Inter;
  src:
    url('Inter-400.woff2') format('woff2'),
    url('Inter-400.woff') format('woff');
  font-weight: 400;
  font-style: normal;
}`);
  });
});

describe('generateTheme (интеграция, consta-theme v3)', () => {
  let outDir: string;
  let fontsDir: string;

  beforeEach(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'ci-figma-theme-'));
    fontsDir = await mkdtemp(join(tmpdir(), 'ci-figma-fonts-'));
    // Локальные заглушки шрифтов, чтобы генерация не ходила в сеть.
    await writeFile(join(fontsDir, 'Inter-400.woff2'), 'x');
    await writeFile(join(fontsDir, 'source-code-pro-400.woff2'), 'x');
    await writeFile(join(fontsDir, 'Source Code Pro-400.woff2'), 'x');
  });

  afterEach(async () => {
    await remove(outDir);
    await remove(fontsDir);
  });

  it('генерирует CSS-файлы по exports.css.targets', async () => {
    await generateTheme(
      { path: MOCK_TOKENS, output: outDir, fonts: fontsDir, clean: true },
      () => undefined,
    );

    // Target base состоит только из примитивов (graphics/size) — не выводится.
    expect(await pathExists(join(outDir, 'Theme.css'))).toBe(false);

    const colorDefault = await readFile(
      join(outDir, '_color', 'Theme_color_gpnDefault.css'),
      'utf8',
    );
    expect(colorDefault).toContain('.Theme_color_gpnDefault{');
    expect(colorDefault).toContain('--color-alpha-8: 8%;');
    // Ни одна переменная набора primitives, кроме alpha, не попадает в CSS.
    expect(colorDefault).not.toContain('--color-scale-');
    expect(colorDefault).toContain(
      'rgb(from #000000 r g b / var(--color-alpha-8))',
    );
    expect(colorDefault).toContain(
      '--color-bg-border: var(--color-border-default);',
    );

    const colorDark = await readFile(
      join(outDir, '_color', 'Theme_color_gpnDark.css'),
      'utf8',
    );
    expect(colorDark).toContain('.Theme_color_gpnDark{');

    const size = await readFile(
      join(outDir, '_size', 'Theme_size_gpnDefault.css'),
      'utf8',
    );
    expect(size).toContain('--size-text-2xs: 10px;');
    // Примитивы (text/font-weight) в CSS не выводятся.
    expect(size).not.toContain('--font-weight-text-');

    const typo = await readFile(
      join(outDir, '_typography', 'Theme_typography_m.css'),
      'utf8',
    );
    expect(typo).toContain('--typography-body-font-size: 16px;');
    expect(typo).toContain('--typography-body-font-family: "Inter";');
    expect(typo).toContain('@font-face');
    expect(
      await pathExists(join(outDir, '_typography', 'Inter-400.woff2')),
    ).toBe(true);

    const font = await readFile(
      join(outDir, '_font', 'Theme_font_gpnDefault.css'),
      'utf8',
    );
    expect(font).toContain("--font-primary: 'Inter', -apple-system");
    expect(font).toContain('@font-face');
    expect(await pathExists(join(outDir, '_font', 'Inter-400.woff2'))).toBe(
      true,
    );

    const shadow = await readFile(
      join(outDir, '_shadow', 'Theme_shadow_gpnDefault.css'),
      'utf8',
    );
    expect(shadow).toContain('--shadow-group:');
    expect(shadow).toContain('var(--shadow-group-1-offset-x)');
  }, 120000);

  it('падает, если в папке нет ни одного consta-theme v3 экспорта', async () => {
    await writeFile(
      join(outDir, 'legacy.tokens.json'),
      JSON.stringify({
        color: { bg: { light: { $type: 'color', $value: '#fff' } } },
      }),
    );

    await expect(
      generateTheme(
        {
          path: outDir,
          output: join(outDir, 'out'),
          fonts: fontsDir,
          clean: true,
        },
        () => undefined,
      ),
    ).rejects.toThrow(/consta-theme v3/);
  }, 120000);
});
