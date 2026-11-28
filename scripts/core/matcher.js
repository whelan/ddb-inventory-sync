/**
 * Item matcher: finds the D&D Beyond definition for a Foundry item.
 *
 * Pure — no Foundry globals. The definition list is whatever the proxy's
 * /proxy/items returns (raw D&D Beyond item definitions, homebrew included
 * when the campaign shares it).
 */

/** Lowercase, drop punctuation and apostrophes, collapse whitespace. */
export function normalizeName(name) {
  return String(name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’'`]/g, '')
    .replace(/[^a-z0-9+]+/g, ' ')
    .trim();
}

/**
 * Name variants tried in order: as written, without a trailing "(...)", "+1 X" ⇄ "X, +1",
 * then D&D Beyond's catalog forms, combined: "+N" taken off and put back after,
 * " Armor" dropped ("Leather Armor +1" → "Leather, +1"), "Flask of" / " Bottle" / " Set"
 * dropped ("Flask of Holy Water" → "Holy Water"), the last word first ("Light Crossbow" →
 * "Crossbow, Light"), the first word last ("Brass Horn of Valhalla" → "Horn of Valhalla (Brass)"),
 * "X of Y Z" → "X of Z (Y)" ("Potion of Greater Healing") and the plural ("Arrow +1" → "Arrows, +1").
 */
export function nameVariants(name) {
  const out = new Set();
  const add = (v) => {
    const t = String(v ?? '').replace(/\s+/g, ' ').trim();
    if (t) out.add(t);
  };
  const base = normalizeName(name);
  const noParen = normalizeName(String(name ?? '').replace(/\s*\([^)]*\)\s*$/, ''));
  add(base);
  add(noParen);
  const roots = [...out];
  for (const r of roots) {
    const lead = r.match(/^\+(\d) (.+)$/);
    if (lead) add(`${lead[2]} +${lead[1]}`);
    const trail = r.match(/^(.+) \+(\d)$/);
    if (trail) add(`+${trail[2]} ${trail[1]}`);
  }
  const words = (c) => c.split(' ');
  const steps = [
    (c) => c.replace(/ \d+ (ft|feet|foot)$/, ''), // "String, 10 ft." → "String"
    (c) => {
      const m = c.match(/^(.+) armor of (.+)$/); // "Half Plate Armor of Gleaming" → "Armor of Gleaming, Half Plate"
      return m ? `armor of ${m[2]} ${m[1]}` : c;
    },
    (c) => c.replace(/^.+ (armor of .+)$/, '$1'), // "Padded Armor of Resistance" → the generic "Armor of Resistance"
    (c) => c.replace(/ armor$/, ''),
    (c) => c.replace(/^(flask|vial|bottle|pint|pouch|bag|box) of /, ''),
    (c) => c.replace(/ (bottle|flask|vial|set)$/, ''),
    (c) => (words(c).length >= 2 ? [words(c).at(-1), ...words(c).slice(0, -1)].join(' ') : c),
    (c) => (words(c).length >= 3 ? [...words(c).slice(1), words(c)[0]].join(' ') : c),
    (c) => {
      const m = c.match(/^(.+ of) (\S+) (.+)$/);
      return m ? `${m[1]} ${m[3]} ${m[2]}` : c;
    },
    (c) => (c.endsWith('s') ? c : `${c}s`)
  ];
  for (const r of roots) {
    let core = r;
    let plus = '';
    const trail = r.match(/^(.+) \+(\d)$/);
    const lead = r.match(/^\+(\d) (.+)$/);
    if (trail) [core, plus] = [trail[1], `+${trail[2]}`];
    else if (lead) [core, plus] = [lead[2], `+${lead[1]}`];
    const cores = [core];
    for (const step of steps) for (const c of [...cores]) {
      const x = step(c);
      if (x && !cores.includes(x)) cores.push(x);
    }
    for (const c of cores) {
      add(plus ? `${c} ${plus}` : c);
      if (plus) add(`${plus} ${c}`);
    }
  }
  return [...out].filter(Boolean);
}

/**
 * Gear D&D Beyond names its own way, tried only after every variant missed
 * (normalized Foundry name → normalized D&D Beyond name).
 */
export const NAME_ALIASES = new Map([
  ['pitcher', 'jug or pitcher'],
  ['tankard', 'flask or tankard'],
  ['scroll case', 'map or scroll case'],
  ['map case', 'map or scroll case'],
  ['elemental gem of air', 'elemental gem blue sapphire'],
  ['elemental gem of earth', 'elemental gem yellow diamond'],
  ['elemental gem of fire', 'elemental gem red corundum'],
  ['elemental gem of water', 'elemental gem emerald'],
  ['bag of sand', 'little bag of sand'],
  ['chess set', 'dragonchess set'],
  ['book of lore', 'book'],
  ['book of shadows', 'book'],
  ['prayer book', 'book']
]);

/**
 * Build a name → definition index. When several definitions share a name the
 * best one wins: homebrew (a vault item pushed to D&D Beyond is the one this
 * campaign means) over a current official item over a legacy one (2014 and
 * 2024 printings of "Potion of Healing" share the name).
 * @param {Array<{id:number, entityTypeId:number, name:string, isHomebrew?:boolean, isLegacy?:boolean}>} definitions
 */
export function buildIndex(definitions) {
  const rank = (d) => (d.isHomebrew ? 3 : d.isLegacy ? 1 : 2);
  const index = new Map();
  // `${entityTypeId}:${id}` -> entry, for items matched by a flag (ids repeat across types).
  index.byKey = new Map();
  // D&D Beyond names without their trailing "(...)" ("Rope, Hempen (50 feet)"), tried last.
  index.loose = new Map();
  for (const def of definitions ?? []) {
    const d = def?.definition ?? def; // tolerate wrapped rows
    if (!d || !Number.isInteger(d.id) || !Number.isInteger(d.entityTypeId) || !d.name) continue;
    const key = normalizeName(d.name);
    const entry = {
      id: d.id,
      entityTypeId: d.entityTypeId,
      name: d.name,
      isHomebrew: !!d.isHomebrew,
      isLegacy: !!d.isLegacy,
      stackable: typeof d.stackable === 'boolean' ? d.stackable : null,
      bundleSize: Number.isInteger(d.bundleSize) ? d.bundleSize : null,
      cost: Number.isFinite(Number(d.cost)) && d.cost !== null ? Number(d.cost) : null
    };
    index.byKey.set(`${entry.entityTypeId}:${entry.id}`, entry);
    const looseKey = normalizeName(String(d.name).replace(/\s*\([^)]*\)\s*$/, ''));
    if (looseKey && looseKey !== normalizeName(d.name)) {
      const was = index.loose.get(looseKey);
      if (!was || rank(entry) > rank(was)) index.loose.set(looseKey, entry);
    }
    const existing = index.get(key);
    if (!existing || rank(entry) > rank(existing)) index.set(key, entry);
  }
  return index;
}

/**
 * Resolve the definition for an item.
 * @param {{name:string, flags?:object}} item  plain data (item.toObject() or a test double)
 * @param {Map} index  from buildIndex
 * @param {string} moduleId
 * @returns {{id:number, entityTypeId:number, stackable?:boolean|null, bundleSize?:number|null, source:'flag'|'ddbimporter'|'name'} | null}
 */
export function matchDefinition(item, index, moduleId) {
  // A flag names the definition; the catalog (when loaded) says how D&D Beyond stacks it.
  const fromFlag = (id, entityTypeId, source) => {
    const hit = index?.byKey?.get(`${entityTypeId}:${id}`);
    return hit ? { id, entityTypeId, stackable: hit.stackable ?? null, bundleSize: hit.bundleSize ?? null, cost: hit.cost ?? null, source } : { id, entityTypeId, source };
  };
  const own = item?.flags?.[moduleId]?.definition;
  if (Number.isInteger(own?.id) && Number.isInteger(own?.entityTypeId)) return fromFlag(own.id, own.entityTypeId, 'flag');
  const imp = item?.flags?.ddbimporter;
  if (Number.isInteger(imp?.definitionId) && Number.isInteger(imp?.definitionEntityTypeId)) {
    return fromFlag(imp.definitionId, imp.definitionEntityTypeId, 'ddbimporter');
  }
  if (!index) return null;
  const variants = nameVariants(item?.name);
  const alias = NAME_ALIASES.get(normalizeName(item?.name));
  const found = (hit) => ({ id: hit.id, entityTypeId: hit.entityTypeId, stackable: hit.stackable ?? null, bundleSize: hit.bundleSize ?? null, cost: hit.cost ?? null, source: 'name' });
  for (const variant of variants) if (index.get(variant)) return found(index.get(variant));
  if (alias && (index.get(alias) ?? index.loose?.get(alias))) return found(index.get(alias) ?? index.loose.get(alias));
  for (const variant of variants) if (index.loose?.get(variant)) return found(index.loose.get(variant));
  return null;
}
