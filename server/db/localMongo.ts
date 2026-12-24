import fs from 'fs';
import path from 'path';
import { ObjectId } from 'mongodb';
import type { Db, MongoClient } from 'mongodb';

const LOCAL_DB_PATH = path.resolve(process.cwd(), 'private_storage', 'local_mongo_db.json');

type Doc = Record<string, unknown>;

function serializeValue(val: unknown): unknown {
  if (val instanceof ObjectId) return { __oid: val.toHexString() };
  if (val instanceof Date) return { __date: val.toISOString() };
  if (Array.isArray(val)) return val.map(serializeValue);
  if (val && typeof val === 'object') {
    const out: Doc = {};
    for (const [k, v] of Object.entries(val as Doc)) {
      if (v !== undefined) out[k] = serializeValue(v);
    }
    return out;
  }
  return val;
}

function deserializeValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(deserializeValue);
  if (val && typeof val === 'object') {
    const obj = val as Doc;
    if (typeof obj.__oid === 'string' && Object.keys(obj).length === 1) {
      return new ObjectId(obj.__oid);
    }
    if (typeof obj.__date === 'string' && Object.keys(obj).length === 1) {
      return new Date(obj.__date);
    }
    const out: Doc = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = deserializeValue(v);
    }
    return out;
  }
  return val;
}

function cloneDoc<T>(doc: T): T {
  return deserializeValue(serializeValue(doc)) as T;
}

function normalizeComparable(val: unknown): unknown {
  if (val instanceof ObjectId) return val.toHexString();
  if (val instanceof Date) return val.getTime();
  return val;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (a instanceof ObjectId || b instanceof ObjectId) {
    return String(a) === String(b);
  }
  if (a instanceof Date || b instanceof Date) {
    const ta = a instanceof Date ? a.getTime() : new Date(String(a)).getTime();
    const tb = b instanceof Date ? b.getTime() : new Date(String(b)).getTime();
    return ta === tb;
  }
  return false;
}

function getByPath(doc: unknown, fieldPath: string): unknown[] {
  const parts = fieldPath.split('.');
  let current: unknown[] = [doc];
  for (const part of parts) {
    const next: unknown[] = [];
    for (const item of current) {
      if (item == null || typeof item !== 'object') continue;
      const val = (item as Doc)[part];
      if (Array.isArray(val)) {
        next.push(val);
        for (const el of val) next.push(el);
      } else {
        next.push(val);
      }
    }
    current = next;
  }
  return current;
}

function getScalarPath(doc: unknown, fieldPath: string): unknown {
  const parts = fieldPath.split('.');
  let cur: unknown = doc;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Doc)[part];
  }
  return cur;
}

function setByPath(doc: Doc, fieldPath: string, value: unknown): void {
  const parts = fieldPath.split('.');
  let cur: Doc = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
    cur = cur[p] as Doc;
  }
  cur[parts[parts.length - 1]] = value;
}

function evalExpr(expr: unknown, doc: Doc, vars: Doc = {}): unknown {
  if (typeof expr === 'string') {
    if (expr.startsWith('$$')) return vars[expr.slice(2)];
    if (expr.startsWith('$')) return getScalarPath(doc, expr.slice(1));
    return expr;
  }
  if (!expr || typeof expr !== 'object' || Array.isArray(expr)) return expr;

  const obj = expr as Doc;
  if ('$toString' in obj) {
    const v = evalExpr(obj.$toString, doc, vars);
    return v == null ? '' : String(v);
  }
  if ('$arrayElemAt' in obj) {
    const [arrExpr, idxExpr] = obj.$arrayElemAt as [unknown, number];
    const arr = evalExpr(arrExpr, doc, vars);
    const idx = Number(evalExpr(idxExpr, doc, vars));
    if (!Array.isArray(arr)) return undefined;
    return idx >= 0 ? arr[idx] : arr[arr.length + idx];
  }
  if ('$size' in obj) {
    const arr = evalExpr(obj.$size, doc, vars);
    return Array.isArray(arr) ? arr.length : 0;
  }
  if ('$year' in obj) {
    const v = evalExpr(obj.$year, doc, vars);
    const d = v instanceof Date ? v : new Date(String(v));
    return Number.isNaN(d.getTime()) ? 0 : d.getUTCFullYear();
  }
  if ('$month' in obj) {
    const v = evalExpr(obj.$month, doc, vars);
    const d = v instanceof Date ? v : new Date(String(v));
    return Number.isNaN(d.getTime()) ? 0 : d.getUTCMonth() + 1;
  }
  if ('$eq' in obj) {
    const [a, b] = obj.$eq as [unknown, unknown];
    return valuesEqual(evalExpr(a, doc, vars), evalExpr(b, doc, vars));
  }
  if ('$ne' in obj) {
    const [a, b] = obj.$ne as [unknown, unknown];
    return !valuesEqual(evalExpr(a, doc, vars), evalExpr(b, doc, vars));
  }
  // Composite object expression (e.g. group _id)
  const out: Doc = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = evalExpr(v, doc, vars);
  }
  return out;
}

function matchCondition(candidates: unknown[], cond: unknown): boolean {
  if (cond instanceof RegExp) {
    return candidates.some((c) => typeof c === 'string' && cond.test(c));
  }
  if (cond && typeof cond === 'object' && !(cond instanceof ObjectId) && !(cond instanceof Date) && !Array.isArray(cond)) {
    const ops = cond as Doc;
    const keys = Object.keys(ops);
    if (keys.some((k) => k.startsWith('$'))) {
      for (const [op, opVal] of Object.entries(ops)) {
        switch (op) {
          case '$eq':
            if (!candidates.some((c) => valuesEqual(c, opVal))) return false;
            break;
          case '$ne':
            if (candidates.some((c) => valuesEqual(c, opVal))) return false;
            break;
          case '$in': {
            const list = Array.isArray(opVal) ? opVal : [];
            if (!candidates.some((c) => list.some((item) => valuesEqual(c, item)))) return false;
            break;
          }
          case '$nin': {
            const list = Array.isArray(opVal) ? opVal : [];
            if (candidates.some((c) => list.some((item) => valuesEqual(c, item)))) return false;
            break;
          }
          case '$gt': {
            const target = normalizeComparable(opVal) as number | string;
            if (!candidates.some((c) => c != null && (normalizeComparable(c) as number | string) > target)) return false;
            break;
          }
          case '$gte': {
            const target = normalizeComparable(opVal) as number | string;
            if (!candidates.some((c) => c != null && (normalizeComparable(c) as number | string) >= target)) return false;
            break;
          }
          case '$lt': {
            const target = normalizeComparable(opVal) as number | string;
            if (!candidates.some((c) => c != null && (normalizeComparable(c) as number | string) < target)) return false;
            break;
          }
          case '$lte': {
            const target = normalizeComparable(opVal) as number | string;
            if (!candidates.some((c) => c != null && (normalizeComparable(c) as number | string) <= target)) return false;
            break;
          }
          case '$exists': {
            const exists = candidates.some((c) => c !== undefined);
            if (Boolean(opVal) !== exists) return false;
            break;
          }
          case '$regex': {
            const rx = opVal instanceof RegExp ? opVal : new RegExp(String(opVal), String(ops.$options || ''));
            if (!candidates.some((c) => typeof c === 'string' && rx.test(c))) return false;
            break;
          }
          case '$options':
            break;
          default:
            break;
        }
      }
      return true;
    }
  }
  return candidates.some((c) => valuesEqual(c, cond));
}

function matchesFilter(doc: Doc, filter: Doc | undefined, vars: Doc = {}): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;

  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      const list = Array.isArray(cond) ? (cond as Doc[]) : [];
      if (!list.some((sub) => matchesFilter(doc, sub, vars))) return false;
      continue;
    }
    if (key === '$and') {
      const list = Array.isArray(cond) ? (cond as Doc[]) : [];
      if (!list.every((sub) => matchesFilter(doc, sub, vars))) return false;
      continue;
    }
    if (key === '$expr') {
      if (!evalExpr(cond, doc, vars)) return false;
      continue;
    }
    const candidates = getByPath(doc, key);
    if (!matchCondition(candidates, cond)) return false;
  }
  return true;
}

function sortDocs(docs: Doc[], sortSpec: Record<string, 1 | -1>): Doc[] {
  const entries = Object.entries(sortSpec);
  if (entries.length === 0) return docs;
  return [...docs].sort((a, b) => {
    for (const [field, dir] of entries) {
      const va = normalizeComparable(getScalarPath(a, field));
      const vb = normalizeComparable(getScalarPath(b, field));
      if (va === vb) continue;
      if (va == null) return dir === 1 ? -1 : 1;
      if (vb == null) return dir === 1 ? 1 : -1;
      if ((va as number | string) < (vb as number | string)) return dir === 1 ? -1 : 1;
      if ((va as number | string) > (vb as number | string)) return dir === 1 ? 1 : -1;
    }
    return 0;
  });
}

function applyProjection(doc: Doc, projection: Doc): Doc {
  const keys = Object.keys(projection);
  if (keys.length === 0) return doc;
  const isInclusion = keys.some((k) => k !== '_id' && projection[k] !== 0 && projection[k] !== false);
  if (isInclusion) {
    const out: Doc = {};
    if (projection._id !== 0 && projection._id !== false && '_id' in doc) {
      out._id = doc._id;
    }
    for (const [k, v] of Object.entries(projection)) {
      if (v === 0 || v === false) continue;
      if (v === 1 || v === true) {
        if (k in doc) out[k] = doc[k];
      } else {
        out[k] = evalExpr(v, doc);
      }
    }
    return out;
  }
  const out = { ...doc };
  for (const [k, v] of Object.entries(projection)) {
    if (v === 0 || v === false) delete out[k];
  }
  return out;
}

function applyUpdate(doc: Doc, update: Doc, filter: Doc, isInsert = false): Doc {
  const next = cloneDoc(doc);

  if (update.$set && typeof update.$set === 'object') {
    for (const [k, v] of Object.entries(update.$set as Doc)) {
      if (k.includes('.$.')) {
        const [arrField, subField] = k.split('.$.');
        const arr = next[arrField];
        if (Array.isArray(arr)) {
          // Match element using filter condition like 'items.productId'
          const filterEntries = Object.entries(filter).filter(([fk]) => fk.startsWith(`${arrField}.`));
          for (const el of arr) {
            if (!el || typeof el !== 'object') continue;
            const matched = filterEntries.every(([fk, fv]) => {
              const subKey = fk.slice(arrField.length + 1);
              return valuesEqual((el as Doc)[subKey], fv);
            });
            if (matched) {
              setByPath(el as Doc, subField, cloneDoc(v));
              break;
            }
          }
        }
      } else {
        setByPath(next, k, cloneDoc(v));
      }
    }
  }

  if (isInsert && update.$setOnInsert && typeof update.$setOnInsert === 'object') {
    for (const [k, v] of Object.entries(update.$setOnInsert as Doc)) {
      if (getScalarPath(next, k) === undefined) {
        setByPath(next, k, cloneDoc(v));
      }
    }
  }

  if (update.$inc && typeof update.$inc === 'object') {
    for (const [k, v] of Object.entries(update.$inc as Doc)) {
      const cur = Number(getScalarPath(next, k) ?? 0);
      setByPath(next, k, cur + Number(v));
    }
  }

  if (update.$unset && typeof update.$unset === 'object') {
    for (const k of Object.keys(update.$unset as Doc)) {
      delete next[k];
    }
  }

  return next;
}

class LocalCursor {
  private docs: Doc[];
  private sortSpec: Record<string, 1 | -1> | null = null;
  private skipCount = 0;
  private limitCount: number | null = null;
  private projectionSpec: Doc | null = null;

  constructor(docs: Doc[], projection?: Doc) {
    this.docs = docs;
    if (projection) this.projectionSpec = projection;
  }

  sort(spec: Record<string, 1 | -1>) {
    this.sortSpec = spec;
    return this;
  }

  skip(n: number) {
    this.skipCount = n;
    return this;
  }

  limit(n: number) {
    this.limitCount = n;
    return this;
  }

  project(spec: Doc) {
    this.projectionSpec = spec;
    return this;
  }

  async toArray(): Promise<Doc[]> {
    let list = this.docs.map((d) => cloneDoc(d));
    if (this.sortSpec) list = sortDocs(list, this.sortSpec);
    if (this.skipCount > 0) list = list.slice(this.skipCount);
    if (this.limitCount !== null && this.limitCount > 0) list = list.slice(0, this.limitCount);
    if (this.projectionSpec) {
      const proj = this.projectionSpec;
      list = list.map((d) => applyProjection(d, proj));
    }
    return list;
  }
}

class LocalAggregationCursor {
  private runner: () => Doc[];
  constructor(runner: () => Doc[]) {
    this.runner = runner;
  }
  async toArray(): Promise<Doc[]> {
    return this.runner();
  }
}

class LocalCollection {
  private store: LocalMongoStore;
  private name: string;

  constructor(store: LocalMongoStore, name: string) {
    this.store = store;
    this.name = name;
  }

  private list(): Doc[] {
    return this.store.getCollectionArray(this.name);
  }

  async createIndex(): Promise<string> {
    return `${this.name}_idx`;
  }

  find(filter: Doc = {}, options?: { projection?: Doc; sort?: Record<string, 1 | -1>; limit?: number; skip?: number }) {
    const matched = this.list().filter((d) => matchesFilter(d, filter));
    const cursor = new LocalCursor(matched, options?.projection);
    if (options?.sort) cursor.sort(options.sort);
    if (options?.skip) cursor.skip(options.skip);
    if (options?.limit) cursor.limit(options.limit);
    return cursor;
  }

  async findOne(filter: Doc = {}, options?: { sort?: Record<string, 1 | -1>; projection?: Doc }): Promise<Doc | null> {
    let matched = this.list().filter((d) => matchesFilter(d, filter));
    if (options?.sort) matched = sortDocs(matched, options.sort);
    if (matched.length === 0) return null;
    const found = cloneDoc(matched[0]);
    return options?.projection ? applyProjection(found, options.projection) : found;
  }

  async countDocuments(filter: Doc = {}): Promise<number> {
    return this.list().filter((d) => matchesFilter(d, filter)).length;
  }

  async distinct(field: string, filter: Doc = {}): Promise<unknown[]> {
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (const d of this.list()) {
      if (!matchesFilter(d, filter)) continue;
      const val = getScalarPath(d, field);
      if (val === undefined) continue;
      const vals = Array.isArray(val) ? val : [val];
      for (const v of vals) {
        const key = String(v);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(v);
        }
      }
    }
    return out;
  }

  async insertOne(doc: Doc): Promise<{ acknowledged: true; insertedId: ObjectId | unknown }> {
    const copy = cloneDoc(doc);
    if (copy._id === undefined) copy._id = new ObjectId();
    this.list().push(copy);
    this.store.persist();
    return { acknowledged: true, insertedId: copy._id };
  }

  async insertMany(docs: Doc[]): Promise<{ acknowledged: true; insertedCount: number }> {
    const arr = this.list();
    for (const doc of docs) {
      const copy = cloneDoc(doc);
      if (copy._id === undefined) copy._id = new ObjectId();
      arr.push(copy);
    }
    this.store.persist();
    return { acknowledged: true, insertedCount: docs.length };
  }

  async updateOne(filter: Doc, update: Doc, options?: { upsert?: boolean }) {
    const arr = this.list();
    const idx = arr.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) {
      if (options?.upsert) {
        const base: Doc = { _id: new ObjectId() };
        for (const [k, v] of Object.entries(filter)) {
          if (!k.startsWith('$') && !(v && typeof v === 'object' && Object.keys(v as Doc).some((x) => x.startsWith('$')))) {
            setByPath(base, k, cloneDoc(v));
          }
        }
        arr.push(applyUpdate(base, update, filter, true));
        this.store.persist();
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    }
    arr[idx] = applyUpdate(arr[idx], update, filter, false);
    this.store.persist();
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
  }

  async updateMany(filter: Doc, update: Doc) {
    const arr = this.list();
    let count = 0;
    for (let i = 0; i < arr.length; i++) {
      if (matchesFilter(arr[i], filter)) {
        arr[i] = applyUpdate(arr[i], update, filter, false);
        count++;
      }
    }
    if (count > 0) this.store.persist();
    return { acknowledged: true, matchedCount: count, modifiedCount: count };
  }

  async findOneAndUpdate(
    filter: Doc,
    update: Doc,
    options?: { returnDocument?: 'before' | 'after'; upsert?: boolean }
  ): Promise<Doc | null> {
    const arr = this.list();
    const idx = arr.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) {
      if (options?.upsert) {
        const base: Doc = { _id: new ObjectId() };
        const created = applyUpdate(base, update, filter, true);
        arr.push(created);
        this.store.persist();
        return options.returnDocument === 'before' ? null : cloneDoc(created);
      }
      return null;
    }
    const before = cloneDoc(arr[idx]);
    const after = applyUpdate(arr[idx], update, filter, false);
    arr[idx] = after;
    this.store.persist();
    return options?.returnDocument === 'before' ? before : cloneDoc(after);
  }

  async deleteOne(filter: Doc) {
    const arr = this.list();
    const idx = arr.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) return { acknowledged: true, deletedCount: 0 };
    arr.splice(idx, 1);
    this.store.persist();
    return { acknowledged: true, deletedCount: 1 };
  }

  async deleteMany(filter: Doc) {
    const arr = this.list();
    const before = arr.length;
    const remaining = arr.filter((d) => !matchesFilter(d, filter));
    this.store.setCollectionArray(this.name, remaining);
    const deletedCount = before - remaining.length;
    if (deletedCount > 0) this.store.persist();
    return { acknowledged: true, deletedCount };
  }

  aggregate(pipeline: Doc[]) {
    return new LocalAggregationCursor(() =>
      this.store.runPipeline(
        this.list().map((d) => cloneDoc(d)),
        pipeline
      )
    );
  }
}

class LocalMongoStore {
  private collections: Map<string, Doc[]> = new Map();

  constructor() {
    this.loadFromDisk();
  }

  private loadFromDisk() {
    try {
      if (!fs.existsSync(LOCAL_DB_PATH)) return;
      const raw = fs.readFileSync(LOCAL_DB_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown[]>;
      for (const [col, docs] of Object.entries(parsed)) {
        this.collections.set(
          col,
          Array.isArray(docs) ? (docs.map(deserializeValue) as Doc[]) : []
        );
      }
    } catch {
      // Start fresh if local DB file is missing or malformed
    }
  }

  persist() {
    try {
      fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
      const obj: Record<string, unknown> = {};
      for (const [k, v] of this.collections.entries()) {
        obj[k] = serializeValue(v);
      }
      fs.writeFileSync(LOCAL_DB_PATH, JSON.stringify(obj, null, 2), 'utf8');
    } catch {
      // Ignore write failures in read-only environments
    }
  }

  getCollectionArray(name: string): Doc[] {
    if (!this.collections.has(name)) this.collections.set(name, []);
    return this.collections.get(name)!;
  }

  setCollectionArray(name: string, docs: Doc[]): void {
    this.collections.set(name, docs);
  }

  runPipeline(input: Doc[], pipeline: Doc[], vars: Doc = {}): Doc[] {
    let docs = input;

    for (const stage of pipeline) {
      if ('$match' in stage) {
        docs = docs.filter((d) => matchesFilter(d, stage.$match as Doc, vars));
      } else if ('$addFields' in stage) {
        const spec = stage.$addFields as Doc;
        docs = docs.map((d) => {
          const next = { ...d };
          for (const [k, expr] of Object.entries(spec)) {
            next[k] = evalExpr(expr, d, vars);
          }
          return next;
        });
      } else if ('$unwind' in stage) {
        const unwindSpec = stage.$unwind;
        const fieldPath =
          typeof unwindSpec === 'string'
            ? unwindSpec.replace(/^\$/, '')
            : String((unwindSpec as Doc).path || '').replace(/^\$/, '');
        const preserve =
          typeof unwindSpec === 'object' && Boolean((unwindSpec as Doc).preserveNullAndEmptyArrays);
        const out: Doc[] = [];
        for (const d of docs) {
          const arr = getScalarPath(d, fieldPath);
          if (Array.isArray(arr) && arr.length > 0) {
            for (const item of arr) {
              const copy = cloneDoc(d);
              setByPath(copy, fieldPath, cloneDoc(item));
              out.push(copy);
            }
          } else if (preserve) {
            out.push(cloneDoc(d));
          }
        }
        docs = out;
      } else if ('$group' in stage) {
        const spec = stage.$group as Doc;
        const groups = new Map<string, { idVal: unknown; items: Doc[] }>();
        for (const d of docs) {
          const idVal = spec._id === null ? null : evalExpr(spec._id, d, vars);
          const key = JSON.stringify(serializeValue(idVal));
          if (!groups.has(key)) groups.set(key, { idVal, items: [] });
          groups.get(key)!.items.push(d);
        }
        const out: Doc[] = [];
        for (const { idVal, items } of groups.values()) {
          const row: Doc = { _id: idVal };
          for (const [field, accSpec] of Object.entries(spec)) {
            if (field === '_id') continue;
            const acc = accSpec as Doc;
            if ('$sum' in acc) {
              row[field] = items.reduce((sum, item) => {
                const v = typeof acc.$sum === 'number' ? acc.$sum : Number(evalExpr(acc.$sum, item, vars) ?? 0);
                return sum + (Number.isNaN(v) ? 0 : v);
              }, 0);
            } else if ('$avg' in acc) {
              const nums = items
                .map((item) => Number(evalExpr(acc.$avg, item, vars)))
                .filter((n) => !Number.isNaN(n));
              row[field] = nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
            } else if ('$first' in acc) {
              row[field] = items.length > 0 ? evalExpr(acc.$first, items[0], vars) : null;
            } else if ('$push' in acc) {
              row[field] = items.map((item) => evalExpr(acc.$push, item, vars));
            }
          }
          out.push(row);
        }
        docs = out;
      } else if ('$sort' in stage) {
        docs = sortDocs(docs, stage.$sort as Record<string, 1 | -1>);
      } else if ('$skip' in stage) {
        docs = docs.slice(Number(stage.$skip) || 0);
      } else if ('$limit' in stage) {
        docs = docs.slice(0, Number(stage.$limit) || 0);
      } else if ('$count' in stage) {
        const countField = String(stage.$count);
        docs = docs.length > 0 ? [{ [countField]: docs.length }] : [];
      } else if ('$project' in stage) {
        const proj = stage.$project as Doc;
        docs = docs.map((d) => applyProjection(d, proj));
      } else if ('$lookup' in stage) {
        const l = stage.$lookup as Doc;
        const fromDocs = this.getCollectionArray(String(l.from)).map((d) => cloneDoc(d));
        const asField = String(l.as);
        if (Array.isArray(l.pipeline)) {
          docs = docs.map((d) => {
            const localVars: Doc = { ...vars };
            if (l.let && typeof l.let === 'object') {
              for (const [vk, vExpr] of Object.entries(l.let as Doc)) {
                localVars[vk] = evalExpr(vExpr, d, vars);
              }
            }
            const joined = this.runPipeline(fromDocs, l.pipeline as Doc[], localVars);
            return { ...d, [asField]: joined };
          });
        } else {
          const lf = String(l.localField);
          const ff = String(l.foreignField);
          docs = docs.map((d) => {
            const lv = getScalarPath(d, lf);
            const joined = fromDocs.filter((fd) => valuesEqual(getScalarPath(fd, ff), lv));
            return { ...d, [asField]: joined };
          });
        }
      } else if ('$facet' in stage) {
        const facets = stage.$facet as Record<string, Doc[]>;
        const outRow: Doc = {};
        for (const [facetName, subPipeline] of Object.entries(facets)) {
          outRow[facetName] = this.runPipeline(
            docs.map((d) => cloneDoc(d)),
            subPipeline,
            vars
          );
        }
        docs = [outRow];
      }
    }

    return docs;
  }
}

export function createLocalMongoConnection(): { client: MongoClient; db: Db } {
  const store = new LocalMongoStore();
  const db = {
    collection: (name: string) => new LocalCollection(store, name),
  } as unknown as Db;

  const client = {
    startSession: () => ({
      withTransaction: async <T>(fn: () => Promise<T>) => fn(),
      endSession: async () => {},
    }),
    close: async () => {},
  } as unknown as MongoClient;

  return { client, db };
}
