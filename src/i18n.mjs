import { computed, ref } from 'vue'

export const storageKey = 'dockyard.language'
const legacyStorageKey = 'stormtrooper.language'

export function savedLanguage(storage) {
  try {
    const raw = storage?.getItem(storageKey) ?? storage?.getItem(legacyStorageKey)
    return raw === 'en' ? 'en' : 'de'
  } catch {
    return 'de'
  }
}

const storage = () => {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

export const language = ref(savedLanguage(storage()))
export const locale = computed(() => (language.value === 'en' ? 'en-GB' : 'de-DE'))
const dictVersion = ref(0)
let currentPrinterName = ''
let currentIsToolchanger = false

let enDict = null
let enPatterns = null
let enLoadPromise = null

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function buildPatterns(dict) {
  return Object.entries(dict)
    .filter(([key]) => /\{\d+\}/.test(key) && !['T{0}: {1}{2}', 'T{0}: {1}. {2}'].includes(key))
    .map(([key, value]) => ({
      regex: new RegExp(
        '^' +
          key
            .split(/(\{\d+\})/)
            .map(part => (/^\{\d+\}$/.test(part) ? '(.+?)' : escapeRegex(part)))
            .join('') +
          '$',
      ),
      slots: [...key.matchAll(/\{(\d+)\}/g)].map(match => match[1]),
      value,
      specificity: key.replace(/\{\d+\}/g, '').length,
    }))
    .sort((a, b) => b.specificity - a.specificity)
}

export function setEnDictionary(dict) {
  if (!dict || typeof dict !== 'object') return
  enDict = dict
  enPatterns = buildPatterns(dict)
  dictVersion.value += 1
}

export async function ensureLanguageLoaded(lang = language.value) {
  if (lang !== 'en' || enDict) return
  if (!enLoadPromise) {
    enLoadPromise = import('./locales/en.json', { with: { type: 'json' } })
      .then(mod => {
        setEnDictionary(mod.default ?? mod)
      })
      .catch(() => {
        enLoadPromise = null
      })
  }
  await enLoadPromise
}

export function setDocumentTitle(
  value = language.value,
  printerName = currentPrinterName,
  isToolchanger = currentIsToolchanger,
) {
  currentPrinterName = typeof printerName === 'string' ? printerName.trim() : ''
  currentIsToolchanger = Boolean(isToolchanger)
  if (typeof document === 'undefined') return
  document.documentElement.lang = value
  const suffix = currentIsToolchanger
    ? value === 'en'
      ? 'Toolchanger cockpit'
      : 'Toolchanger-Cockpit'
    : value === 'en'
      ? 'Printer cockpit'
      : 'Drucker-Cockpit'
  document.title = currentPrinterName ? `DOCKYARD · ${currentPrinterName} — ${suffix}` : `DOCKYARD · ${suffix}`
}

export function setLanguage(value) {
  if (!['de', 'en'].includes(value)) return
  language.value = value
  if (value === 'en' && !enDict) {
    void ensureLanguageLoaded('en')
  }
  try {
    storage()?.setItem(storageKey, value)
  } catch {
    // Language still works with blocked storage.
  }
  setDocumentTitle(value)
}

setDocumentTitle(language.value)
if (language.value === 'en') {
  void ensureLanguageLoaded('en')
}

export function translate(source, lang = 'de', params, depth = 0) {
  if (typeof source !== 'string') return source
  const dict = lang === 'en' ? enDict : null
  if (params) {
    return (dict ? (dict[source] ?? source) : source).replace(/\{(\d+)\}/g, (_, id) =>
      String(translate(params[id] ?? '', lang, undefined, depth + 1)),
    )
  }
  if (lang !== 'en' || !dict || depth > 5) return source
  if (Object.hasOwn(dict, source)) return dict[source]
  const trimmed = source.trim()
  if (trimmed !== source && Object.hasOwn(dict, trimmed)) return source.replace(trimmed, dict[trimmed])
  if (enPatterns) {
    for (const { regex, slots, value } of enPatterns) {
      const match = regex.exec(source)
      if (match) {
        const values = Object.fromEntries(
          slots.map((id, index) => [id, translate(match[index + 1], lang, undefined, depth + 1)]),
        )
        return value.replace(/\{(\d+)\}/g, (_, id) => values[id])
      }
    }
  }
  for (const suffix of [' · zuletzt', ' · wechselt zu diesem Tool']) {
    if (source.endsWith(suffix) && Object.hasOwn(dict, suffix)) {
      return translate(source.slice(0, -suffix.length), lang, undefined, depth + 1) + dict[suffix]
    }
  }
  return source
}

export const t = (source, params) => {
  void dictVersion.value
  return translate(source, language.value, params)
}
