// Генератор CSS-тем из Design Tokens в формате «consta-theme» (schemaVersion 3),
// выгруженных из Figma (см. __mocks__/figmaExportNew/consta-neo.new.tokens.json).
//
// Запуск в dev (babel компилирует .ts -> .js):
//   yarn theme:generate
// или вручную:
//   yarn babel src/ci/ciFigmaThemeTransform/ciFigmaThemeTransform.ts --out-file src/ci/ciFigmaThemeTransform/ciFigmaThemeTransform.js
//   node ./src/ci/ciFigmaThemeTransform/ciFigmaThemeTransform.js --path=./src/ci/ciFigmaThemeTransform/__mocks__/figmaExportNew --output=./src/theme
//
// Флаг --clean: полностью очищает папку экспорта перед генерацией,
// чтобы удалить устаревшие файлы прошлых запусков.
//
// ---------------------------------------------------------------------------
// Структура входного файла (consta-theme v3):
//   * collections   — наборы токенов: primitives, semantic-color, semantic-metrics,
//                     semantic-typography. У каждого токена: type, unit, cssName,
//                     values (значение на каждый режим коллекции), order.
//   * modifiers     — оси модификаторов (color, typography, control, font, size,
//                     space, shadow) и их варианты; вариант задаёт режим каждой
//                     коллекции: { color: { gpnDefault: { modes: { primitives:
//                     'default', 'semantic-color': 'light' } } } }.
//   * exports.css.targets — явный план генерации: для каждого выходного файла
//                     указаны file, selector, modifier (или modes), sources
//                     (какие токены включать) и declarations (совместимость).
//
// Генерация идёт строго по exports.css.targets: на каждый target создаётся один
// CSS-файл с указанным селектором. Токены собираются из sources (по коллекции,
// include.all / include.prefix и режиму target-а).
//
// Правила преобразования значений:
//   * unit токена подставляется после значения: 14 + "px" -> "14px".
//   * ссылка на другой семантический токен -> var(--…).
//   * ссылка на примитив -> значение примитива инлайнится; переменные набора
//     primitives в итоговый CSS не выводятся (кроме alpha).
//   * цвет с alphaReference -> rgb(from <hex примитива> r g b / var(--color-alpha-N)).
//     Коллекция alpha выводится в color-файлы с переименованием --alpha-N -> --color-alpha-N.
//   * строки при stringFormat: "quoted" берутся в кавычки.
//   * составные тени (compose: "shadow") собираются в box-shadow из слоёв.
//
// Шрифты: семейства, встречающиеся в файле, скачиваются из Google Fonts
// (если их нет в локальной папке fonts) и вставляются в итоговый файл
// блоками @font-face; файлы шрифтов копируются рядом с CSS.
// ---------------------------------------------------------------------------

import { Command, flags } from '@oclif/command';
import {
  copy,
  ensureDir,
  lstat,
  pathExists,
  readdir,
  readJSON,
  remove,
  writeFile,
} from 'fs-extra';
import { dirname, join } from 'path';

import { DownloadedGoogleFont, downloadGoogleFont } from './googleFonts';

// ---------------------------------------------------------------------------
// Типы входного формата
// ---------------------------------------------------------------------------

export type TokenValue = {
  value?: unknown;
  resolvedValue?: unknown;
  reference?: string;
  alphaReference?: string;
  generated?: unknown;
  formula?: unknown;
};

export type ThemeToken = {
  type: string;
  unit?: string | null;
  cssName: string;
  values: Record<string, TokenValue>;
  order?: number;
};

export type ThemeCollection = {
  layer?: string;
  defaultMode: string;
  modes?: Record<string, unknown>;
  cssExport?: string;
  tokens: Record<string, ThemeToken>;
};

export type ThemeSource = {
  collection: string;
  include?: { all?: boolean; prefix?: string };
  section?: string;
  stringFormat?: string;
};

export type ShadowLayer = {
  'inset'?: boolean;
  'offset-x'?: { reference?: string };
  'offset-y'?: { reference?: string };
  'blur'?: { reference?: string };
  'spread'?: { reference?: string };
  'color'?: { reference?: string };
};

export type ThemeDeclarationValue = {
  reference?: string;
  emit?: 'var' | 'resolved';
  compose?: string;
  layers?: ShadowLayer[];
  unit?: string;
};

export type ThemeDeclaration = {
  name: string;
  value: ThemeDeclarationValue;
  group?: string;
  order?: number;
};

export type ThemeTarget = {
  file: string;
  selector: string;
  modifier?: { axis: string; value: string };
  modes?: Record<string, string>;
  sources: ThemeSource[];
  declarations: ThemeDeclaration[];
};

export type ThemeExport = {
  name?: string;
  namespace?: string;
  collections: Record<string, ThemeCollection>;
  modifiers?: Record<string, Record<string, { modes: Record<string, string> }>>;
  exports?: {
    css?: {
      targets?: Record<string, ThemeTarget>;
      alphaFormat?: string;
    };
  };
};

// ---------------------------------------------------------------------------
// Константы
// ---------------------------------------------------------------------------

// Префикс cssName примитивной коллекции alpha.
export const ALPHA_TOKEN_PREFIX = 'alpha/';
// Публичное имя alpha-переменной в color-файлах (--alpha-N -> --color-alpha-N).
export const COLOR_ALPHA_VAR_PREFIX = '--color-alpha-';

// Поддерживаемые расширения шрифтов и соответствующие им CSS-форматы.
const FONT_FORMATS: Record<string, string> = {
  woff2: 'woff2',
  woff: 'woff',
  ttf: 'truetype',
  otf: 'opentype',
};

type FontFile = { name: string; sourcePath: string };

const FONT_FILE_REGEX = /^(.+)-(\d+)\.(woff2|woff|ttf|otf)$/i;

// ---------------------------------------------------------------------------
// Общие хелперы
// ---------------------------------------------------------------------------

/**
 * Переименовывает cssName alpha-примитива в публичное имя color-файла:
 * --alpha-6 -> --color-alpha-6.
 */
export const renameAlphaVar = (cssName: string): string =>
  cssName.replace(/^--alpha-/, COLOR_ALPHA_VAR_PREFIX);

/**
 * Подставляет unit токена после значения: withUnit(14, 'px') -> '14px'.
 * Пустой unit оставляет значение без изменений.
 */
export const withUnit = (value: unknown, unit?: string | null): string => {
  if (value === undefined || value === null) {
    return '';
  }
  const str = `${value}`;
  return unit ? `${str}${unit}` : str;
};

/**
 * Достаёт первое имя семейства из значения font-family.
 * "'Inter', -apple-system, ..." -> "Inter".
 * Ссылки вида "var(--…)" не являются литеральным списком — возвращаем null.
 */
export const getFirstFontFamily = (value: string): string | null => {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('var(')) {
    return null;
  }
  const first = trimmed.split(',')[0].trim();
  if (!first) {
    return null;
  }
  return first.replace(/^["']|["']$/g, '');
};

const quoteFontFamily = (font: string) => {
  // Имена с пробелами в font-family нужно брать в кавычки.
  if (/\s/.test(font)) {
    return `"${font}"`;
  }
  return font;
};

// ---------------------------------------------------------------------------
// Работа со шрифтами
// ---------------------------------------------------------------------------

/**
 * Рекурсивно ищет файлы шрифтов указанного семейства в папке fonts
 * и группирует их по весу. Имя файла вида "<Family>-<weight>.<ext>".
 * Поиск ведётся рекурсивно, поэтому шрифты могут лежать как прямо в папке,
 * так и в подпапке с именем семейства (например fonts/Inter/Inter-100.woff2).
 */
export const collectFontFiles = async (
  fontsPath: string,
  family: string,
): Promise<Map<number, FontFile[]>> => {
  const result = new Map<number, FontFile[]>();

  if (!fontsPath || !(await pathExists(fontsPath))) {
    return result;
  }

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir);
    const tasks = entries.map(async (entry) => {
      const fullPath = join(dir, entry);
      const stat = await lstat(fullPath);
      if (stat.isDirectory()) {
        await walk(fullPath);
        return;
      }
      const match = FONT_FILE_REGEX.exec(entry);
      if (match && match[1] === family) {
        const weight = Number(match[2]);
        if (!result.has(weight)) {
          result.set(weight, []);
        }
        result.get(weight)!.push({ name: entry, sourcePath: fullPath });
      }
    });
    await Promise.all(tasks);
  };

  await walk(fontsPath);
  return result;
};

/**
 * Формирует блок @font-face для одного начертания из локальных файлов.
 * Более современные форматы (woff2) идут первыми.
 */
export const buildFontFace = (
  family: string,
  weight: number,
  files: FontFile[],
): string => {
  const sorted = [...files].sort((a, b) => {
    const extA = a.name.split('.').pop()!.toLowerCase();
    const extB = b.name.split('.').pop()!.toLowerCase();
    if (extA === extB) {
      return 0;
    }
    return extA === 'woff2' ? -1 : 1;
  });

  const src = sorted
    .map((file) => {
      const ext = file.name.split('.').pop()!.toLowerCase();
      const format = FONT_FORMATS[ext] || ext;
      return `    url('${file.name}') format('${format}')`;
    })
    .join(',\n');

  return [
    '@font-face {',
    `  font-family: ${family};`,
    `  src:\n${src};`,
    `  font-weight: ${weight};`,
    '  font-style: normal;',
    '}',
  ].join('\n');
};

/**
 * Формирует блок @font-face для скачанной из Google Fonts грани.
 * Каждая грань соответствует одному подмножеству глифов (latin, cyrillic и т.д.)
 * и содержит unicode-range, поэтому на одну пару «семейство + вес» может
 * приходиться несколько блоков.
 */
export const buildSubsetFontFace = (
  family: string,
  font: DownloadedGoogleFont,
): string => {
  // Более современные форматы (woff2) идут первыми, за ними — woff-fallback.
  const sources = [`    url('${font.fileName}') format('woff2')`];
  if (font.woffFileName) {
    sources.push(`    url('${font.woffFileName}') format('woff')`);
  }

  const lines = [
    '@font-face {',
    `  font-family: ${quoteFontFamily(family)};`,
    `  font-style: ${font.style};`,
    `  font-weight: ${font.weight};`,
    `  src:\n${sources.join(',\n')};`,
  ];
  if (font.unicodeRange) {
    lines.push(`  unicode-range: ${font.unicodeRange};`);
  }
  lines.push('}');
  return lines.join('\n');
};

/**
 * Собирает @font-face для одного семейства: сначала пробует локальные файлы
 * из папки fonts, иначе скачивает из Google Fonts (с кэшированием в папке fonts).
 * Файлы шрифтов копируются в fontOutputDir.
 */
export const buildFontFacesForFamily = async (
  family: string,
  fontsPath: string,
  fontOutputDir: string,
  copiedFonts: Set<string>,
  log: (message: string) => void,
): Promise<string[]> => {
  const faces: string[] = [];
  const copyTasks: Array<Promise<void>> = [];

  const filesByWeight = await collectFontFiles(fontsPath, family);

  if (filesByWeight.size > 0) {
    filesByWeight.forEach((files, weight) => {
      faces.push(buildFontFace(family, weight, files));
      files.forEach((file) => {
        if (copiedFonts.has(file.name)) {
          return;
        }
        copiedFonts.add(file.name);
        copyTasks.push(copy(file.sourcePath, join(fontOutputDir, file.name)));
      });
    });
    await Promise.all(copyTasks);
    return faces;
  }

  // Локальных файлов шрифта нет — пробуем скачать из Google Fonts.
  let downloaded: DownloadedGoogleFont[] = [];
  try {
    downloaded = await downloadGoogleFont(family, fontsPath);
  } catch (err) {
    log(
      `failed to download font "${family}" from Google Fonts: ${
        err instanceof Error ? err.message : err
      }`,
    );
  }

  downloaded.forEach((font) => {
    faces.push(buildSubsetFontFace(family, font));
    const filesToCopy: Array<{ name: string; sourcePath: string }> = [
      { name: font.fileName, sourcePath: font.sourcePath },
    ];
    if (font.woffFileName && font.woffSourcePath) {
      filesToCopy.push({
        name: font.woffFileName,
        sourcePath: font.woffSourcePath,
      });
    }
    filesToCopy.forEach(({ name, sourcePath }) => {
      if (copiedFonts.has(name)) {
        return;
      }
      copiedFonts.add(name);
      copyTasks.push(copy(sourcePath, join(fontOutputDir, name)));
    });
  });

  if (downloaded.length > 0) {
    log(`downloaded "${family}" from Google Fonts`);
  }

  await Promise.all(copyTasks);
  return faces;
};

// ---------------------------------------------------------------------------
// Индексация и резолвинг токенов
// ---------------------------------------------------------------------------

export type IndexedToken = {
  collectionName: string;
  key: string;
  token: ThemeToken;
};

/**
 * Строит индекс всех токенов по полному пути "<collection>/<key>"
 * (например "primitives/color/scale/neutral/1300"), чтобы разрешать ссылки.
 */
export const buildTokenIndex = (
  collections: Record<string, ThemeCollection>,
): Map<string, IndexedToken> => {
  const index = new Map<string, IndexedToken>();
  Object.entries(collections).forEach(([collectionName, collection]) => {
    Object.entries(collection.tokens).forEach(([key, token]) => {
      index.set(`${collectionName}/${key}`, { collectionName, key, token });
    });
  });
  return index;
};

/**
 * Возвращает resolvedValue токена для указанного режима (или первого доступного).
 */
export const getResolvedValue = (token: ThemeToken, mode?: string): unknown => {
  const modes = token.values || {};
  const keys = Object.keys(modes);
  const value = mode && modes[mode] ? modes[mode] : modes[keys[0]];
  return value ? value.resolvedValue : undefined;
};

/**
 * Возвращает значение токена для указанного режима (или первого доступного).
 */
const getTokenValue = (token: ThemeToken, mode?: string): TokenValue => {
  const modes = token.values || {};
  const keys = Object.keys(modes);
  return mode && modes[mode] ? modes[mode] : modes[keys[0]] || {};
};

/**
 * Фильтрует токены коллекции по include-правилу источника (all | prefix).
 * Возвращает записи [key, token] в порядке объявления.
 */
export const filterTokens = (
  collection: ThemeCollection,
  include?: ThemeSource['include'],
): Array<[string, ThemeToken]> => {
  const entries = Object.entries(collection.tokens);
  if (!include || include.all) {
    return entries;
  }
  if (include.prefix) {
    return entries.filter(([key]) => key.startsWith(include.prefix!));
  }
  return entries;
};

/**
 * Определяет режим коллекции для конкретного target-а.
 * Режимы берутся из modifiers по modifier-у target-а либо из target.modes.
 */
export const getTargetModes = (
  target: ThemeTarget,
  modifiers?: ThemeExport['modifiers'],
): Record<string, string> => {
  if (target.modifier && modifiers) {
    const axis = modifiers[target.modifier.axis];
    const variant = axis && axis[target.modifier.value];
    if (variant && variant.modes) {
      return variant.modes;
    }
  }
  return target.modes || {};
};

const applyStringFormat = (
  value: string,
  token: ThemeToken,
  stringFormat?: string,
): string => {
  if (stringFormat === 'quoted' && token.type === 'string') {
    return `"${value}"`;
  }
  return value;
};

/**
 * Преобразует значение токена в CSS-значение:
 *   * ссылка на семантический токен -> var(--…);
 *   * ссылка на примитив -> инлайн resolvedValue примитива (+ unit токена),
 *     а при наличии alphaReference — rgb(from var(--color-scale-…) r g b /
 *     var(--color-alpha-N));
 *   * обычное значение -> resolvedValue + unit.
 */
export const resolveTokenValue = (
  token: ThemeToken,
  mode: string | undefined,
  tokenIndex: Map<string, IndexedToken>,
  stringFormat?: string,
): string => {
  const value = getTokenValue(token, mode);

  if (value.reference) {
    const root = value.reference.split('/')[0];
    const target = tokenIndex.get(value.reference);

    if (target && root !== 'primitives') {
      return `var(${target.token.cssName})`;
    }

    if (target && value.alphaReference) {
      const alpha = tokenIndex.get(value.alphaReference);
      const alphaName = alpha ? renameAlphaVar(alpha.token.cssName) : '';
      // Базовый цвет инлайним (итоговое значение примитива), т.к. переменные
      // набора primitives в CSS не выводятся.
      const base = withUnit(getResolvedValue(target.token), target.token.unit);
      return `rgb(from ${base} r g b / var(${alphaName}))`;
    }

    if (target) {
      // Примитив инлайним: примитивы (кроме цветовых шкал и alpha) не выводятся.
      const resolved = getResolvedValue(target.token);
      return applyStringFormat(
        withUnit(resolved, token.unit),
        token,
        stringFormat,
      );
    }
  }

  return applyStringFormat(
    withUnit(value.resolvedValue, token.unit),
    token,
    stringFormat,
  );
};

/**
 * Разворачивает объявление target-а в CSS-значение:
 *   * compose: "shadow" -> box-shadow из слоёв (ссылки через var());
 *   * emit: "var" -> var(--…);
 *   * emit: "resolved" -> resolvedValue токена (+ unit).
 */
export const resolveDeclarationValue = (
  declaration: ThemeDeclaration,
  tokenIndex: Map<string, IndexedToken>,
): string => {
  const { value } = declaration;

  if (value.compose === 'shadow') {
    const layers = value.layers || [];
    return layers
      .map((layer) => {
        const parts: string[] = [];
        if (layer.inset) {
          parts.push('inset');
        }
        (['offset-x', 'offset-y', 'blur', 'spread'] as const).forEach((key) => {
          const ref = layer[key];
          const target = ref && ref.reference && tokenIndex.get(ref.reference);
          if (target) {
            parts.push(`var(${target.token.cssName})`);
          }
        });
        const colorTarget =
          layer.color &&
          layer.color.reference &&
          tokenIndex.get(layer.color.reference);
        if (colorTarget) {
          parts.push(`var(${colorTarget.token.cssName})`);
        }
        return parts.join(' ');
      })
      .join(', ');
  }

  if (value.reference) {
    const target = tokenIndex.get(value.reference);
    if (!target) {
      return '';
    }
    if (value.emit === 'var') {
      return `var(${target.token.cssName})`;
    }
    const unit = value.unit || target.token.unit;
    return withUnit(getResolvedValue(target.token), unit);
  }

  return '';
};

// ---------------------------------------------------------------------------
// Сборка объявлений для target-а
// ---------------------------------------------------------------------------

export type BuiltTarget = {
  target: ThemeTarget;
  declarations: Record<string, string>;
  fontFamilies: Set<string>;
};

/**
 * Собирает объявления (cssName -> значение) для одного target-а:
 *   * токены из sources (с учётом режима target-а и stringFormat); из набора
 *     primitives выводятся только alpha (в color-файлы с переименованием
 *     --alpha-N -> --color-alpha-N), остальные примитивы инлайнятся;
 *   * явные declarations (совместимость).
 * Также собирает семейства шрифтов, встречающиеся в файле.
 */
export const buildTarget = (
  target: ThemeTarget,
  themeExport: ThemeExport,
  tokenIndex: Map<string, IndexedToken>,
): BuiltTarget => {
  const { collections, modifiers } = themeExport;
  const modes = getTargetModes(target, modifiers);
  const declarations: Record<string, string> = {};
  const fontFamilies = new Set<string>();

  target.sources.forEach((source) => {
    const collection = collections[source.collection];
    if (!collection) {
      return;
    }
    const isPrimitives = source.collection === 'primitives';
    const mode = modes[source.collection] || collection.defaultMode;

    filterTokens(collection, source.include).forEach(([key, token]) => {
      // Из набора primitives в CSS выводим только alpha (в color-файлы,
      // с переименованием --alpha-N -> --color-alpha-N). Остальные примитивы
      // не выводятся: ссылки на них инлайнятся в значение.
      if (isPrimitives && !key.startsWith(ALPHA_TOKEN_PREFIX)) {
        return;
      }
      const name = isPrimitives ? renameAlphaVar(token.cssName) : token.cssName;
      declarations[name] = resolveTokenValue(
        token,
        mode,
        tokenIndex,
        source.stringFormat,
      );

      if (token.type === 'string' && token.cssName.includes('font-family')) {
        const family = getFirstFontFamily(
          `${getResolvedValue(token, mode) ?? ''}`,
        );
        if (family) {
          fontFamilies.add(family);
        }
      }
    });
  });

  target.declarations.forEach((declaration) => {
    const value = resolveDeclarationValue(declaration, tokenIndex);
    if (value) {
      declarations[declaration.name] = value;
    }

    const ref = declaration.value.reference;
    if (ref && ref.includes('text/font-stack/')) {
      const fontStackToken = tokenIndex.get(ref);
      if (fontStackToken) {
        const family = getFirstFontFamily(
          `${getResolvedValue(fontStackToken.token) ?? ''}`,
        );
        if (family) {
          fontFamilies.add(family);
        }
      }
    }
  });

  return { target, declarations, fontFamilies };
};

// ---------------------------------------------------------------------------
// Вывод CSS
// ---------------------------------------------------------------------------

/**
 * Формирует CSS-блок селектора с объявлениями переменных.
 */
export const formatCss = (
  selector: string,
  declarations: Record<string, string>,
): string =>
  `${selector}{` +
  `\n${Object.keys(declarations)
    .sort()
    .map((key) => `${key}: ${declarations[key]};`)
    .join('\n')}` +
  `\n}`;

// ---------------------------------------------------------------------------
// Основная функция генерации
// ---------------------------------------------------------------------------

/**
 * Опции генерации тем. Совпадают с флагами CLI-команды.
 */
export type GenerateThemeOptions = {
  path: string;
  output: string;
  fonts: string;
  file?: string;
  clean?: boolean;
};

/**
 * Логгер, который используется генератором для вывода прогресса.
 */
export type LogFn = (message: string) => void;

const isThemeExport = (data: any): data is ThemeExport =>
  Boolean(
    data &&
    data.collections &&
    data.exports &&
    data.exports.css &&
    data.exports.css.targets,
  );

/**
 * Ядро генератора: читает токены в формате consta-theme, собирает CSS-переменные
 * по exports.css.targets, генерирует @font-face и пишет результат в папку экспорта.
 */
export const generateTheme = async (
  options: GenerateThemeOptions,
  log: LogFn,
): Promise<void> => {
  const tokenFiles = (await readdir(options.path)).filter((entry) =>
    entry.endsWith('.tokens.json'),
  );

  if (tokenFiles.length === 0) {
    throw new Error(`No *.tokens.json files found in "${options.path}".`);
  }

  const outputPathDir = join(options.output);

  // При необходимости полностью очищаем папку экспорта.
  await ensureDir(outputPathDir);
  if (options.clean) {
    const existing = await readdir(outputPathDir);
    await Promise.all(
      existing.map(async (entry) => {
        const entryPath = join(outputPathDir, entry);
        if (await pathExists(entryPath)) {
          await remove(entryPath);
        }
      }),
    );
  }

  let generated = 0;

  await Promise.all(
    tokenFiles.map(async (tokenFile) => {
      const data = await readJSON(join(options.path, tokenFile));
      if (!isThemeExport(data)) {
        log(`skipping ${tokenFile}: not a consta-theme v3 export`);
        return;
      }

      log(`parsing ${tokenFile} ...`);

      const targets = data.exports!.css!.targets!;
      const tokenIndex = buildTokenIndex(data.collections);

      const builtTargets = Object.values(targets).map((target) =>
        buildTarget(target, data, tokenIndex),
      );

      log(
        `detected theme files: ${builtTargets
          .map((built) => built.target.file)
          .join(', ')}`,
      );

      await Promise.all(
        builtTargets.map(async (built) => {
          if (Object.keys(built.declarations).length === 0) {
            log(`skipping ${built.target.file}: no declarations`);
            return;
          }
          const outputFile = join(outputPathDir, built.target.file);
          const fontOutputDir = dirname(outputFile);
          await ensureDir(fontOutputDir);

          // @font-face для семейств, встречающихся в файле.
          let fontCss = '';
          if (built.fontFamilies.size > 0) {
            const copiedFonts = new Set<string>();
            const blocks: string[] = [];
            const facesByFamily = await Promise.all(
              [...built.fontFamilies].map((family) =>
                buildFontFacesForFamily(
                  family,
                  options.fonts,
                  fontOutputDir,
                  copiedFonts,
                  log,
                ),
              ),
            );
            facesByFamily.forEach((faces) => blocks.push(...faces));
            if (blocks.length > 0) {
              fontCss = blocks.join('\n\n');
              log(
                `generated @font-face for "${built.target.file}": ${[
                  ...built.fontFamilies,
                ].join(', ')}`,
              );
            }
          }

          const css = formatCss(built.target.selector, built.declarations);
          const content = fontCss ? `${fontCss}\n\n${css}` : css;

          if (await pathExists(outputFile)) {
            await remove(outputFile);
          }
          await writeFile(outputFile, content);
          generated += 1;
        }),
      );
    }),
  );

  if (generated === 0) {
    throw new Error(
      `No consta-theme v3 exports found in "${options.path}" (*.tokens.json with exports.css.targets).`,
    );
  }
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

class GenerateCommand extends Command {
  async run() {
    const hrStart = process.hrtime();
    const { flags } = this.parse<CiFlags, {}>(GenerateCommand as any);

    this.log(`generating theme in ${flags.path} ...`);

    try {
      await generateTheme(flags, (message) => this.log(message));
    } catch (err) {
      this.error(err as any);
    }

    const hrEnd = process.hrtime(hrStart);

    this.log(`${flags.path} is transformed!`);

    this.log(`Execution time: ${hrEnd[0]}s`);
  }
}

GenerateCommand.flags = {
  path: flags.string({
    description: 'The input path',
    default: undefined,
  }),
  file: flags.string({
    description:
      'Deprecated: ignored. All *.tokens.json files from --path are used.',
    default: 'consta-neo.tokens.json',
  }),
  output: flags.string({
    description: 'The output path',
    default: 'src/theme',
  }),
  fonts: flags.string({
    description:
      'Path to the folder with font files (searched for @font-face generation)',
    // Папка шрифтов: по умолчанию <скрипт>/fonts. Внутри могут лежать как
    // файлы напрямую, так и подпапки с именами семейств (fonts/Inter/...).
    default: join(__dirname, 'fonts'),
  }),
  clean: flags.boolean({
    description: 'Clean the export directory before generation',
    default: false,
  }),
};

type CiFlags = {
  path: string;
  file: string;
  output: string;
  fonts: string;
  clean: boolean;
};

// Запускаем команду только когда файл выполняется как главный скрипт
// (node ciFigmaThemeTransform.js), а не когда импортируется модулем —
// это позволяет покрывать логику тестами без побочного запуска CLI.
if (typeof require !== 'undefined' && require.main === module) {
  GenerateCommand.run();
}

export const runCli = () => GenerateCommand.run();
