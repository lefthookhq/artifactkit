/**
 * The SQL behind the native `GrantStore` and `DocStore` (ADR 0007, step 5), written once and rendered
 * for two homes:
 *
 *  - plain Postgres: unqualified names in the connection's search path, called as `select fn(...)`;
 *  - Supabase: tables and helpers in the private `artifactkit` schema, thin `public.artifactkit_*`
 *    entry points (SECURITY INVOKER, empty search_path, executable by `service_role` only).
 *
 * Every entry point is a function that takes values, never SQL text. A query arrives as a jsonb array
 * of `{field, op, value}` clauses and is evaluated by `doc_matches`, whose operator is compared
 * against a fixed list of literals: there is no dynamic SQL anywhere, so there is nothing to inject
 * into. That is also what lets one definition serve both a direct connection and a Data API that
 * will only ever call RPCs.
 *
 * Why functions and not client-side SQL: a batch must be all-or-nothing, and the injected pool is a
 * three-method interface with no transaction handle (a pooled `query` may land on any connection). A
 * function is one statement, so it is one transaction on every driver.
 *
 * Semantics follow `src/domain/db/query.ts`, which stays the reference. Where jsonb and the
 * evaluator would disagree the adapter does not guess: it sends only the clauses SQL can answer
 * exactly (see `pushable` in rpc-stores.ts) and lets the application's evaluator finish the rest.
 */

import { quoteIdentifier } from './identifier.ts';

export interface SqlDialect {
  /** A table, qualified for this home. */
  table(name: string): string;
  /** An internal helper function (not callable by an API client). */
  helper(name: string): string;
  /** An entry point the adapters call. */
  entry(name: string): string;
  /** Function attributes: SECURITY INVOKER with a pinned search path on Supabase, nothing on Postgres. */
  readonly attrs: string;
  /** Emit explicit revoke/grant statements for entry points and helpers (Supabase). */
  readonly lockDown: boolean;
}

export const POSTGRES_DIALECT: SqlDialect = {
  table: (name) => name,
  helper: (name) => `artifactkit_${name}`,
  entry: (name) => name,
  attrs: '',
  lockDown: false,
};

/**
 * Plain Postgres with every object in one chosen schema, so the stores can sit beside a host's own tables.
 * Names are fully qualified, so nothing depends on `search_path`; the function attributes stay empty
 * because a function body that names every table needs no pinned path. With no schema this is
 * `POSTGRES_DIALECT`, byte for byte.
 */
export function postgresDialect(schema?: string): SqlDialect {
  if (schema === undefined) return POSTGRES_DIALECT;
  const q = quoteIdentifier(schema);
  return {
    table: (name) => `${q}.${name}`,
    helper: (name) => `${q}.artifactkit_${name}`,
    entry: (name) => `${q}.${name}`,
    attrs: '',
    lockDown: false,
  };
}

export const SUPABASE_DIALECT: SqlDialect = {
  table: (name) => `artifactkit.${name}`,
  helper: (name) => `artifactkit.${name}`,
  entry: (name) => `public.${name}`,
  attrs: "security invoker\nset search_path = ''",
  lockDown: true,
};

/**
 * The runtime schema version. Bumped when a function an older adapter depends on changes meaning.
 * `artifactkit_schema_version()` returns it so an adapter can refuse to write something an older
 * schema would silently drop (the runtime declaration on an artifact, and now the share passphrase).
 *
 * 2 → 3 adds `artifact_meta.share_password_hash`, written by the same RPC that writes the share.
 */
export const RUNTIME_SCHEMA_VERSION = 3;
export const SUPABASE_EVENT_SCHEMA_VERSION = 3;

interface Entry {
  readonly name: string;
  /** `name type, name type` as written in the definition, defaults included. */
  readonly params: string;
  /** The types alone, as `revoke`/`grant` need them. */
  readonly types: string;
  readonly returns: string;
  readonly language: 'sql' | 'plpgsql';
  readonly volatility: '' | 'stable';
  readonly body: (d: SqlDialect) => string;
}

const tableDefinitions = (d: SqlDialect): string => `
create table if not exists ${d.table('artifact_grant')} (
  artifact_id  text not null,
  subject      text not null,
  kind         text not null check (kind in ('principal', 'email', 'link')),
  subject_id   text,
  level        text not null check (level in ('view', 'interact', 'admin')),
  created_at   text not null,
  created_by   text not null,
  primary key (artifact_id, subject)
);

-- "C" collation on the path columns so ordering is by code point, the same order the application's
-- evaluator uses for ids; the check keeps path, parent and id from drifting apart.
create table if not exists ${d.table('artifact_document')} (
  artifact_id  text not null,
  path         text collate "C" not null,
  parent       text collate "C" not null,
  id           text collate "C" not null,
  data         jsonb not null,
  version      integer not null,
  created_at   text not null,
  updated_at   text not null,
  updated_by   text not null,
  primary key (artifact_id, path),
  check (path = parent || '/' || id)
);
-- A collection read: every direct child of one path, in id order (also the default query order).
create index if not exists artifact_document_parent
  on ${d.table('artifact_document')} (artifact_id, parent, id);
-- Equality and array-contains on top-level fields: the adapter derives a containment prefilter
-- (data @> {...}) from the == clauses of a query, which this index answers. Range and order-by
-- fields have no general index; add an expression index for a hot one (docs/native-stores.md).
create index if not exists artifact_document_data
  on ${d.table('artifact_document')} using gin (data jsonb_path_ops);
`;

/* ── internal helpers ─────────────────────────────────────────────────── */

const helpers = (d: SqlDialect): string => {
  const H = d.helper;
  const fn = (name: string, args: string, returns: string, body: string, volatility = 'immutable') => `
create or replace function ${H(name)}(${args})
returns ${returns}
language sql
${volatility}
${d.attrs}
as $fn$
${body}
$fn$;`;

  return [
    // The evaluator's typeOrder: null < boolean < number < string < array < object.
    fn(
      'doc_rank',
      'v jsonb',
      'integer',
      `  select case jsonb_typeof(v)
    when 'null' then 0 when 'boolean' then 1 when 'number' then 2 when 'string' then 3 when 'array' then 4 else 5
  end`,
    ),
    // compareValues for what SQL can answer exactly: different ranks by rank, then number, string
    // (code point order) and boolean within a rank. Arrays and objects compare 0 here on purpose:
    // the evaluator orders them by JSON.stringify, which jsonb cannot reproduce, and the adapter
    // detects those rows (`complex`) and falls back instead of trusting this.
    fn(
      'doc_cmp',
      'a jsonb, b jsonb',
      'integer',
      `  select case
    when ${H('doc_rank')}(a) <> ${H('doc_rank')}(b) then ${H('doc_rank')}(a) - ${H('doc_rank')}(b)
    when jsonb_typeof(a) = 'number' then
      case when (a)::numeric < (b)::numeric then -1 when (a)::numeric > (b)::numeric then 1 else 0 end
    when jsonb_typeof(a) = 'string' then
      case when (a #>> '{}') collate "C" < (b #>> '{}') collate "C" then -1
           when (a #>> '{}') collate "C" > (b #>> '{}') collate "C" then 1 else 0 end
    when jsonb_typeof(a) = 'boolean' then
      case when a = b then 0 when a = 'false'::jsonb then -1 else 1 end
    else 0
  end`,
    ),
    // Set membership where the document's value is itself an array or object: jsonb containment is
    // subset-like for those, equality is what the evaluator means, so compare element by element.
    // Kept apart from doc_matches so that stays one expression the planner can inline.
    fn(
      'doc_in',
      'candidates jsonb, v jsonb',
      'boolean',
      `  select case when jsonb_typeof(candidates) = 'array'
    then exists (select 1 from jsonb_array_elements(candidates) e where e = v) else false end`,
    ),
    // One clause against one document body: domain/db/query.ts `matches`, for the clause shapes the
    // adapter sends (values with no object inside; scalars for range and array-contains).
    // A single expression with no subquery, so the planner inlines it into the scan instead of paying
    // a function call per document (the difference was 2.4 s against 20 ms on 20,000 documents).
    // Every branch that could raise on the wrong type sits inside a CASE, which is evaluated in order.
    fn(
      'doc_matches',
      'd jsonb, c jsonb',
      'boolean',
      `  select coalesce(case
    when not jsonb_exists(d, c ->> 'field') then false
    else case c ->> 'op'
      when '==' then (d -> (c ->> 'field')) = (c -> 'value')
      when '!=' then (d -> (c ->> 'field')) <> (c -> 'value')
      when '<' then ${H('doc_rank')}(d -> (c ->> 'field')) = ${H('doc_rank')}(c -> 'value')
                    and ${H('doc_cmp')}(d -> (c ->> 'field'), c -> 'value') < 0
      when '<=' then ${H('doc_rank')}(d -> (c ->> 'field')) = ${H('doc_rank')}(c -> 'value')
                     and ${H('doc_cmp')}(d -> (c ->> 'field'), c -> 'value') <= 0
      when '>' then ${H('doc_rank')}(d -> (c ->> 'field')) = ${H('doc_rank')}(c -> 'value')
                    and ${H('doc_cmp')}(d -> (c ->> 'field'), c -> 'value') > 0
      when '>=' then ${H('doc_rank')}(d -> (c ->> 'field')) = ${H('doc_rank')}(c -> 'value')
                     and ${H('doc_cmp')}(d -> (c ->> 'field'), c -> 'value') >= 0
      when 'in' then case
        when jsonb_typeof(c -> 'value') <> 'array' then false
        when jsonb_typeof(d -> (c ->> 'field')) in ('array', 'object') then ${H('doc_in')}(c -> 'value', d -> (c ->> 'field'))
        else (c -> 'value') @> jsonb_build_array(d -> (c ->> 'field')) end
      when 'not-in' then case
        when jsonb_typeof(c -> 'value') <> 'array' then false
        when jsonb_typeof(d -> (c ->> 'field')) in ('array', 'object') then not ${H('doc_in')}(c -> 'value', d -> (c ->> 'field'))
        else not ((c -> 'value') @> jsonb_build_array(d -> (c ->> 'field'))) end
      when 'array-contains' then case when jsonb_typeof(d -> (c ->> 'field')) = 'array'
        then (d -> (c ->> 'field')) @> jsonb_build_array(c -> 'value') else false end
      else false
    end
  end, false)`,
      // STABLE, not IMMUTABLE: jsonb_build_array is stable, and an immutable function whose body calls a
      // stable one cannot be inlined, which is what made this 100x slower per document.
      'stable',
    ),
  ].join('\n');
};

/* ── entry points ─────────────────────────────────────────────────────── */

const docColumns = (alias: string): string =>
  `'path', ${alias}.path, 'data', ${alias}.data, 'version', ${alias}.version,
   'created_at', ${alias}.created_at, 'updated_at', ${alias}.updated_at, 'updated_by', ${alias}.updated_by`;

const entries = (d: SqlDialect): Entry[] => {
  const T = d.table;
  const H = d.helper;
  const E = d.entry;
  return [
    {
      name: 'artifactkit_schema_version',
      params: '',
      types: '',
      returns: 'integer',
      language: 'sql',
      volatility: 'stable',
      body: () => `  select ${d === SUPABASE_DIALECT ? SUPABASE_EVENT_SCHEMA_VERSION : RUNTIME_SCHEMA_VERSION}`,
    },

    /* grants */
    {
      name: 'artifactkit_grant_put',
      params: 'p_grant jsonb',
      types: 'jsonb',
      returns: 'void',
      language: 'sql',
      volatility: '',
      body: () => `  insert into ${T('artifact_grant')} (artifact_id, subject, kind, subject_id, level, created_at, created_by)
  values (p_grant ->> 'artifact_id', p_grant ->> 'subject', p_grant ->> 'kind', p_grant ->> 'subject_id',
          p_grant ->> 'level', p_grant ->> 'created_at', p_grant ->> 'created_by')
  on conflict (artifact_id, subject) do update
    set kind = excluded.kind, subject_id = excluded.subject_id, level = excluded.level,
        created_at = excluded.created_at, created_by = excluded.created_by`,
    },
    {
      name: 'artifactkit_grant_remove',
      params: 'p_artifact_id text, p_subject text',
      types: 'text, text',
      returns: 'boolean',
      language: 'sql',
      volatility: '',
      body: () => `  with gone as (
    delete from ${T('artifact_grant')} where artifact_id = p_artifact_id and subject = p_subject returning 1
  ) select exists (select 1 from gone)`,
    },
    {
      name: 'artifactkit_grant_list',
      params: 'p_artifact_id text',
      types: 'text',
      returns: 'jsonb',
      language: 'sql',
      volatility: 'stable',
      body: () => `  select coalesce(jsonb_agg(jsonb_build_object(
    'artifact_id', g.artifact_id, 'subject', g.subject, 'kind', g.kind, 'subject_id', g.subject_id,
    'level', g.level, 'created_at', g.created_at, 'created_by', g.created_by
  ) order by g.subject collate "C"), '[]'::jsonb)
  from ${T('artifact_grant')} g where g.artifact_id = p_artifact_id`,
    },
    {
      name: 'artifactkit_grant_remove_artifact',
      params: 'p_artifact_id text',
      types: 'text',
      returns: 'integer',
      language: 'sql',
      volatility: '',
      body: () => `  with gone as (delete from ${T('artifact_grant')} where artifact_id = p_artifact_id returning 1)
  select count(*)::integer from gone`,
    },
    {
      name: 'artifactkit_grant_remove_person',
      params: 'p_email text',
      types: 'text',
      returns: 'integer',
      language: 'sql',
      volatility: '',
      // Equality on the whole subject key, never a pattern: one address must not match another that contains it.
      body: () => `  with gone as (delete from ${T('artifact_grant')} where kind = 'email' and lower(subject) = 'email:' || lower(p_email) returning 1)
  select count(*)::integer from gone`,
    },

    /* documents */
    {
      name: 'artifactkit_doc_get',
      params: 'p_artifact_id text, p_path text',
      types: 'text, text',
      returns: 'jsonb',
      language: 'sql',
      volatility: 'stable',
      body: () => `  select jsonb_build_object(${docColumns('x')})
  from ${T('artifact_document')} x where x.artifact_id = p_artifact_id and x.path = p_path`,
    },
    {
      name: 'artifactkit_doc_list',
      params: 'p_artifact_id text, p_collection text',
      types: 'text, text',
      returns: 'jsonb',
      language: 'sql',
      volatility: 'stable',
      body: () => `  select coalesce(jsonb_agg(jsonb_build_object(${docColumns('x')}) order by x.id), '[]'::jsonb)
  from ${T('artifact_document')} x where x.artifact_id = p_artifact_id and x.parent = p_collection`,
    },
    {
      name: 'artifactkit_doc_count',
      params: 'p_artifact_id text, p_collection text default null',
      types: 'text, text',
      returns: 'integer',
      language: 'sql',
      volatility: 'stable',
      body: () => `  select count(*)::integer from ${T('artifact_document')} x
  where x.artifact_id = p_artifact_id and (p_collection is null or x.parent = p_collection)`,
    },
    {
      name: 'artifactkit_doc_remove_artifact',
      params: 'p_artifact_id text',
      types: 'text',
      returns: 'integer',
      language: 'sql',
      volatility: '',
      body: () => `  with gone as (delete from ${T('artifact_document')} where artifact_id = p_artifact_id returning 1)
  select count(*)::integer from gone`,
    },
    // One write, conditional or not. p_op is {op:'put', mode, expect, doc:{path,parent,id,data,...}} or
    // {op:'remove', path, mode, expect}. mode: 'any' (unconditional), 'absent' (create only),
    // 'version' (only if the stored version is `expect`). Returns whether it took effect.
    {
      name: 'artifactkit_doc_apply',
      params: 'p_artifact_id text, p_op jsonb',
      types: 'text, jsonb',
      returns: 'boolean',
      language: 'plpgsql',
      volatility: '',
      body: () => `declare
  v_rows integer;
  v_doc jsonb := p_op -> 'doc';
  v_mode text := p_op ->> 'mode';
begin
  if p_op ->> 'op' = 'put' then
    if v_mode = 'any' then
      insert into ${T('artifact_document')} (artifact_id, path, parent, id, data, version, created_at, updated_at, updated_by)
      values (p_artifact_id, v_doc ->> 'path', v_doc ->> 'parent', v_doc ->> 'id', v_doc -> 'data',
              (v_doc ->> 'version')::integer, v_doc ->> 'created_at', v_doc ->> 'updated_at', v_doc ->> 'updated_by')
      on conflict (artifact_id, path) do update
        set data = excluded.data, version = excluded.version, created_at = excluded.created_at,
            updated_at = excluded.updated_at, updated_by = excluded.updated_by;
      return true;
    elsif v_mode = 'absent' then
      insert into ${T('artifact_document')} (artifact_id, path, parent, id, data, version, created_at, updated_at, updated_by)
      values (p_artifact_id, v_doc ->> 'path', v_doc ->> 'parent', v_doc ->> 'id', v_doc -> 'data',
              (v_doc ->> 'version')::integer, v_doc ->> 'created_at', v_doc ->> 'updated_at', v_doc ->> 'updated_by')
      on conflict (artifact_id, path) do nothing;
      get diagnostics v_rows = row_count;
      return v_rows > 0;
    elsif v_mode = 'version' then
      update ${T('artifact_document')}
         set data = v_doc -> 'data', version = (v_doc ->> 'version')::integer, created_at = v_doc ->> 'created_at',
             updated_at = v_doc ->> 'updated_at', updated_by = v_doc ->> 'updated_by'
       where artifact_id = p_artifact_id and path = v_doc ->> 'path' and version = (p_op ->> 'expect')::integer;
      get diagnostics v_rows = row_count;
      return v_rows > 0;
    end if;
  elsif p_op ->> 'op' = 'remove' then
    delete from ${T('artifact_document')}
     where artifact_id = p_artifact_id and path = p_op ->> 'path'
       and (v_mode <> 'version' or version = (p_op ->> 'expect')::integer);
    get diagnostics v_rows = row_count;
    return v_rows > 0;
  end if;
  raise exception 'artifactkit_doc_apply: unknown operation';
end`,
    },
    // All-or-nothing. A failed condition raises inside a sub-block, which rolls back every earlier
    // write of the batch, and is reported as {ok:false, index}. An unconditional remove of a
    // document that is already gone is not a failure (the application's own plan treats it so).
    {
      name: 'artifactkit_doc_batch',
      params: 'p_artifact_id text, p_ops jsonb',
      types: 'text, jsonb',
      returns: 'jsonb',
      language: 'plpgsql',
      volatility: '',
      body: () => `declare
  v_op jsonb;
  v_i integer := 0;
begin
  begin
    for v_op in select * from jsonb_array_elements(p_ops) loop
      if not ${E('artifactkit_doc_apply')}(p_artifact_id, v_op)
         and not (v_op ->> 'op' = 'remove' and v_op ->> 'mode' = 'any') then
        raise exception 'artifactkit: a batch condition failed' using errcode = 'AK001';
      end if;
      v_i := v_i + 1;
    end loop;
  exception when sqlstate 'AK001' then
    return jsonb_build_object('ok', false, 'index', v_i);
  end;
  return jsonb_build_object('ok', true);
end`,
    },
    // Where, order-by, limit and cursor for one collection. See the header of this file and
    // rpc-stores.ts for the contract; the notes here are about the SQL.
    //  - The sort is the evaluator's: documents without the field last in both directions, then by
    //    type rank, then value, then id ascending (also for descending: the evaluator breaks ties by
    //    id regardless of direction).
    //  - A cursor is the last row's sort tuple (its value or `missing`, then its id) and the page is
    //    every row STRICTLY after that tuple, whether or not the cursor's own document still exists or
    //    still matches. Rows tied on the value resume by id; rows without the field come after every
    //    row that has it. The application runs the same cut over this result, so the two agree.
    //  - `complex` says some matching document holds, in the ordered field, an array or object (the
    //    evaluator orders those by JSON.stringify) or a string with a character from U+E000 up (the
    //    evaluator compares UTF-16 code units, SQL code points, and they part ways exactly there):
    //    the adapter then ignores this page and lets the evaluator order the documents.
    {
      name: 'artifactkit_doc_query',
      params:
        'p_artifact_id text, p_collection text, p_where jsonb default null, p_contain jsonb default null, ' +
        "p_order_field text default null, p_order_dir text default 'asc', p_cursor jsonb default null, " +
        'p_limit integer default null',
      types: 'text, text, jsonb, jsonb, text, text, jsonb, integer',
      returns: 'jsonb',
      language: 'sql',
      volatility: 'stable',
      body: () => `  with clauses as materialized (
    select w as c from jsonb_array_elements(coalesce(p_where, '[]'::jsonb)) w
  ),
  matched as (
    select x.path, x.id, x.data, x.version, x.created_at, x.updated_at, x.updated_by,
           (p_order_field is not null and jsonb_exists(x.data, p_order_field)) as has_f,
           case when p_order_field is not null and jsonb_exists(x.data, p_order_field) then x.data -> p_order_field end as fv
      from ${T('artifact_document')} x
     where x.artifact_id = p_artifact_id and x.parent = p_collection
       and (p_contain is null or x.data @> p_contain)
       and not exists (select 1 from clauses w where ${H('doc_matches')}(x.data, w.c) is not true)
  ),
  keyed as (
    select m.*, case when m.has_f then ${H('doc_rank')}(m.fv) end as k_rank from matched m
  ),
  ranked as (
    select k.*, row_number() over (order by
      case when k.has_f or p_order_field is null then 0 else 1 end,
      case when p_order_dir <> 'desc' then k.k_rank end asc,
      case when p_order_dir = 'desc' then k.k_rank end desc,
      case when p_order_dir <> 'desc' and k.k_rank = 2 then (k.fv)::numeric end asc,
      case when p_order_dir = 'desc' and k.k_rank = 2 then (k.fv)::numeric end desc,
      (case when p_order_dir <> 'desc' and k.k_rank = 3 then k.fv #>> '{}' end) collate "C" asc,
      (case when p_order_dir = 'desc' and k.k_rank = 3 then k.fv #>> '{}' end) collate "C" desc,
      case when p_order_dir <> 'desc' and k.k_rank = 1 then (k.fv)::boolean end asc,
      case when p_order_dir = 'desc' and k.k_rank = 1 then (k.fv)::boolean end desc,
      k.id asc
    ) as rn
    from keyed k
  ),
  flags as (
    select coalesce(bool_or(r.k_rank >= 4 or (r.k_rank = 3 and (r.fv #>> '{}') ~ '[\\ue000-\\uffff\\U00010000-\\U0010ffff]')), false) as complex
      from ranked r
  ),
  page as (
    select r.* from ranked r
     where case
       when p_cursor is null then true
       -- strictly after the cursor's tuple (value or missing, then id): the same cut the evaluator makes
       when p_order_field is null then r.id > (p_cursor ->> 'id') collate "C"
       when jsonb_exists(p_cursor, 'missing') then not r.has_f and r.id > (p_cursor ->> 'id') collate "C"
       when jsonb_exists(p_cursor, 'value') then
         not r.has_f
         or (case when p_order_dir = 'desc'
               then ${H('doc_cmp')}(r.fv, p_cursor -> 'value') < 0
               else ${H('doc_cmp')}(r.fv, p_cursor -> 'value') > 0 end)
         or (${H('doc_cmp')}(r.fv, p_cursor -> 'value') = 0 and r.id > (p_cursor ->> 'id') collate "C")
       else true end
     order by r.rn
     limit p_limit
  )
  select jsonb_build_object(
    'docs', coalesce((select jsonb_agg(jsonb_build_object(${docColumns('p')}) order by p.rn) from page p), '[]'::jsonb),
    'complex', (select f.complex from flags f)
  )`,
    },
  ];
};

const render = (d: SqlDialect, entry: Entry): string => `
create or replace function ${d.entry(entry.name)}(${entry.params})
returns ${entry.returns}
language ${entry.language}
${entry.volatility ? `${entry.volatility}\n` : ''}${d.attrs ? `${d.attrs}\n` : ''}as $fn$
${entry.body(d)}
$fn$;`;

/** The names of every entry point, for tests, for `SUPABASE_RPC_NAMES`, and for anyone auditing the surface. */
export const RUNTIME_ENTRY_NAMES = entries(POSTGRES_DIALECT).map((e) => e.name);

const HELPER_SIGNATURES = ['doc_rank(jsonb)', 'doc_cmp(jsonb, jsonb)', 'doc_in(jsonb, jsonb)', 'doc_matches(jsonb, jsonb)'] as const;

/** The idempotent schema for grants and documents, rendered for one home. */
export function runtimeSchemaSql(d: SqlDialect): string {
  const parts = [`-- artifactkit runtime stores (ADR 0007): grants and documents. Idempotent.`, tableDefinitions(d), helpers(d)];
  for (const entry of entries(d)) parts.push(render(d, entry));
  if (d.lockDown) {
    parts.push(`
alter table ${d.table('artifact_grant')} enable row level security;
alter table ${d.table('artifact_document')} enable row level security;
revoke all on ${d.table('artifact_grant')}, ${d.table('artifact_document')} from public, anon, authenticated;
grant select, insert, update, delete on ${d.table('artifact_grant')}, ${d.table('artifact_document')} to service_role;
`);
    const signatures = [
      ...HELPER_SIGNATURES.map((s) => d.helper(s)),
      ...entries(d).map((e) => `${d.entry(e.name)}(${e.types})`),
    ];
    for (const s of signatures) parts.push(`revoke all on function ${s} from public, anon, authenticated;`);
    for (const s of signatures) parts.push(`grant execute on function ${s} to service_role;`);
  }
  return parts.join('\n');
}
