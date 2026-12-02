/**
 * Starter skills the facilitator can install in one click (Skills library → "Install starter skills"). They are
 * generic (no customer content) and deliberately conservative: they tell the agent what to check and what to flag,
 * not only what to write. Edit them in the workspace afterwards, or upload better ones.
 */
export interface StarterSkill {
  name: string;
  files: Record<string, string>;
}

const ALTERYX_SKILL = `---
name: alteryx-to-databricks
description: Convert Alteryx Designer workflows (.yxmd, .yxwz, .yxmc macros; XML) into Databricks SQL or PySpark, keeping the tool-by-tool logic traceable. Use when the input is an Alteryx workflow or macro, or the user mentions Alteryx tools such as Formula, Join, Summarize, Filter or Unique.
---

# Alteryx → Databricks

You convert one Alteryx workflow at a time. The goal is code a reviewer can trace back to the workflow, tool by tool,
not the shortest code.

## 1. Read the workflow first
An Alteryx workflow is XML: \`<AlteryxDocument>\` → \`<Nodes>\` (one \`<Node ToolID="n">\` per tool) and \`<Connections>\`.
- The tool type is in \`<GuiSettings Plugin="...">\` (for example \`AlteryxBasePluginsGui.Formula.Formula\`) and
  \`<EngineSettings EngineDllEntryPoint="...">\`.
- Each tool's settings are in \`<Properties><Configuration>\`; the canvas note is in \`<Annotation>\`.
- Containers (\`ToolContainer\`) hold tools in \`<ChildNodes>\`. A disabled container's tools do not run: skip them and say so.
- \`<Connection>\` has \`<Origin ToolID Connection>\` and \`<Destination ToolID Connection>\`. The Connection name is the
  output anchor: Filter has \`True\`/\`False\`; Join has \`Join\`, \`Left\` (unmatched left), \`Right\` (unmatched right);
  Unique has \`Unique\`/\`Duplicates\`. Wireless connections (\`Wireless="True"\`) are still real edges.
- Build the DAG and process tools in topological order. List inputs (DbFileInput, TextInput, Dynamic Input, In-DB
  connect) and outputs (DbFileOutput, In-DB write, Browse is not an output) before writing any code.

See \`reference/tool-map.md\` for the tool-by-tool mapping.

## 2. Write the conversion
- Default target: Databricks SQL, one \`CREATE OR REPLACE TEMPORARY VIEW\` (or CTE) per tool, named
  \`t<ToolID>_<short_purpose>\`, ending in the write to the target table. Use PySpark only when asked or when a tool has
  no clean SQL form (iterative macros, complex Multi-Row logic you cannot express with window functions).
- Put \`-- Alteryx ToolID n: <tool type> <annotation>\` above each step so the reviewer can trace it.
- Inputs: map each file or database input to a Unity Catalog table. If the mapping is not given, use a clearly named
  placeholder \`<catalog>.<schema>.<table>\` and list it under "Inputs to map".
- Keep record order explicit. Alteryx streams rows in order; Spark does not. Where order matters (Sample first N,
  Unique keeps the first record, Multi-Row Formula, Record ID) add an explicit order column (a source key or a
  generated row id from the input) and say which column you used.

## 3. Expression language (Formula, Filter, Multi-Field)
| Alteryx | Databricks SQL | Watch out |
|---|---|---|
| \`[Field]\` | \`Field\` (backtick if it has spaces) | |
| \`IF c THEN a ELSEIF d THEN b ELSE e ENDIF\`, \`IIF(c,a,b)\` | \`CASE WHEN c THEN a WHEN d THEN b ELSE e END\` | |
| \`Substring(s, start, len)\` | \`substring(s, start + 1, len)\` | Alteryx is 0-based, Spark 1-based |
| \`FindString(s, t)\` | \`instr(s, t) - 1\` | Alteryx returns -1 when not found, instr returns 0 |
| \`Left/Right(s, n)\`, \`Trim\`, \`Length\`, \`Uppercase\` | \`left/right\`, \`trim\`, \`length\`, \`upper\` | |
| \`Contains(s, t)\`, \`StartsWith\`, \`EndsWith\` | \`contains\`, \`startswith\`, \`endswith\` (or \`instr(lower(s), lower(t)) > 0\`) | case: see below |
| \`IsNull(x)\`, \`IsEmpty(x)\`, \`Null()\` | \`x IS NULL\`, \`(x IS NULL OR x = '')\`, \`NULL\` | |
| \`ToNumber(s)\`, \`ToString(n, d)\` | \`try_cast(s AS DOUBLE)\`, \`format_number\`/\`cast\` | ToNumber returns 0 for bad input, try_cast returns NULL |
| \`Round(x, mult)\` | \`round(x / mult) * mult\` | Alteryx rounds to a MULTIPLE (0.01, 5, 100) |
| \`DateTimeNow()\`, \`DateTimeToday()\` | \`current_timestamp()\`, \`current_date()\` | time zone |
| \`DateTimeAdd(d, n, "days")\`, \`DateTimeDiff(a, b, "days")\` | \`dateadd(DAY, n, d)\`, \`datediff(DAY, b, a)\` | argument order of the diff |
| \`DateTimeFormat(d, "%Y-%m-%d")\`, \`DateTimeParse\` | \`date_format(d, 'yyyy-MM-dd')\`, \`to_timestamp(s, fmt)\` | translate each % token |
| \`Regex_Match\`, \`Regex_Replace\`, \`REGEX_CountMatches\` | \`s RLIKE p\`, \`regexp_replace\`, \`regexp_count\` | Regex_Match must match the WHOLE string: anchor with ^…$ |

String comparisons and joins: check case sensitivity on sample data. Alteryx's \`=\` on strings is case-insensitive in
formulas; Databricks compares case-sensitively unless you lower() both sides or use a case-insensitive collation.
Flag every place you had to decide.

## 4. Before you finish
- Every tool in the DAG is either converted, deliberately skipped (Browse, disabled containers, comments) with the
  reason, or listed under "Not converted" with what a human must do.
- List: inputs to map, outputs written, assumptions (order columns, case handling, type widths), and checks a
  reviewer should run (row counts per output anchor, totals of numeric outputs, a sample of keys).
- Never claim the conversion is verified. Say what you checked (for example "the SQL compiles") and what you did not.
`;

const ALTERYX_TOOLS = `# Alteryx tool map

| Tool (Plugin suffix) | Databricks | Notes |
|---|---|---|
| DbFileInput / TextInput | source table / VALUES list | map files to UC tables; TextInput becomes an inline VALUES or a small table |
| DbFileOutput | INSERT / MERGE / CREATE TABLE AS | read the Output Options: overwrite, append, update/insert |
| Select (AlteryxSelect) | SELECT with renames and casts | unchecked fields are dropped; \`*Unknown\` keeps new fields |
| Filter | two views: WHERE c and WHERE NOT c OR c IS NULL | NULL goes to the False anchor |
| Formula | SELECT *, expr AS field | formulas run top to bottom; later ones see earlier results |
| Multi-Row Formula | window functions (LAG/LEAD) over an explicit order | needs an order column; "Group by" = PARTITION BY |
| Multi-Field Formula | one expression per field | expand the field list |
| Join | INNER JOIN for Join; LEFT ANTI JOIN for Left; RIGHT side anti join for Right | joins on several fields: all must match; check duplicates |
| Join Multiple | chained joins | outer/inner option per input |
| Union | UNION ALL BY NAME (or by position) | Auto Config by Name vs Position |
| Summarize | GROUP BY with aggregates | Concatenate → concat_ws(sep, collect_list(x)); First/Last need an order |
| Sort | ORDER BY (only if the order is used downstream or in the output) | |
| Sample | ROW_NUMBER over an order, then filter | First N / Last N / every Nth / random % |
| Unique | ROW_NUMBER() OVER (PARTITION BY keys ORDER BY order_col) = 1 | Duplicates anchor = rn > 1 |
| Record ID | row_number() over an explicit order (+ start value - 1) | |
| Append Fields | CROSS JOIN | warn if the source has more than one row |
| Find Replace | join or regexp_replace | "Find any part of field" vs "Entire field" |
| CrossTab | PIVOT (or conditional aggregation) | new column names come from data: list them |
| Transpose | STACK / UNPIVOT | |
| Generate Rows | sequence() + explode | |
| Data Cleansing | trim / regexp_replace / coalesce | read every checkbox |
| Text To Columns | split() / explode | split to rows vs columns |
| RegEx | regexp_extract / regexp_replace / RLIKE | mode: parse, replace, match, tokenize |
| Date Time | date_format / to_timestamp | |
| Dynamic Input / Dynamic Rename | usually PySpark | list what drives the dynamic part |
| Macros (.yxmc), Batch / Iterative | a SQL function, a view per call, or PySpark loop | convert the macro once and call it; iterative macros need a loop |
| In-DB tools (Connect In-DB, Filter In-DB, …) | same as the standard tool | the SQL often already runs in a database: reuse it |
| Browse, Comment, Tool Container | not converted | containers only group tools (respect Disabled) |
| Python / R tools | PySpark / notebook | flag for human review |
`;

const INFORMATICA_SKILL = `---
name: informatica-powercenter-to-databricks
description: Convert Informatica PowerCenter exports (repository XML with POWERMART, MAPPING, TRANSFORMATION, CONNECTOR, SESSION, WORKFLOW) into Databricks SQL or PySpark and a Lakeflow Jobs outline. Use when the input is a PowerCenter mapping, mapplet, session or workflow export.
---

# Informatica PowerCenter → Databricks

## 1. Read the export
\`POWERMART\` → \`REPOSITORY\` → \`FOLDER\` holds \`SOURCE\`/\`TARGET\` definitions (fields and types), \`MAPPING\`
(transformations, instances, connectors), \`MAPPLET\`, \`SESSION\` and \`WORKFLOW\`.
- \`TRANSFORMATION TYPE="..."\`: Source Qualifier, Expression, Filter, Joiner, Lookup Procedure, Aggregator, Router,
  Sorter, Union, Update Strategy, Sequence, Normalizer, Rank, Stored Procedure, Mapplet.
- Ports: \`TRANSFORMFIELD\` with \`PORTTYPE\` (INPUT, OUTPUT, INPUT/OUTPUT, VARIABLE, LOOKUP, RETURN) and \`EXPRESSION\`.
- Settings: \`TABLEATTRIBUTE NAME="Sql Query" | "Source Filter" | "User Defined Join" | "Lookup condition" |
  "Lookup Sql Override" | "Join Condition" | "Join Type" | "Filter Condition" | "Group Filter Condition"\`.
- Data flow: \`CONNECTOR FROMINSTANCE FROMFIELD TOINSTANCE TOFIELD\`. Build the DAG from these.
- Parameters: \`$$NAME\` mapping parameters and \`$PM...\` session variables come from parameter files. List them.

## 2. Convert transformation by transformation
| PowerCenter | Databricks | Watch out |
|---|---|---|
| Source Qualifier | SELECT from the source (use the Sql Query override if present; apply Source Filter, User Defined Join, Sorted Ports, Select Distinct) | override SQL is in the source database's dialect: translate it |
| Expression | SELECT with expressions | VARIABLE ports are evaluated in port order and KEEP their value from the previous row: use LAG over an explicit order, never assume a plain column |
| Filter | WHERE | rows where the condition is NULL are dropped |
| Router | one view per group (WHERE group condition) + DEFAULT group = NOT (any condition) | a row can go to several groups |
| Joiner | JOIN | Master Outer keeps all DETAIL rows (detail LEFT JOIN master); Detail Outer keeps all MASTER rows. Do not swap them |
| Lookup (connected) | LEFT JOIN on the lookup condition | multiple-match policy (first/last/any/error): dedupe the lookup explicitly with ROW_NUMBER and say how |
| Lookup (unconnected, :LKP.x(...)) | scalar subquery or LEFT JOIN, once per call site | |
| Aggregator | GROUP BY | non-aggregated output ports return a value from the LAST row of the group: flag them, pick an explicit rule |
| Sorter | ORDER BY / DISTINCT | only matters if used downstream |
| Union | UNION ALL | |
| Update Strategy | MERGE (DD_INSERT / DD_UPDATE / DD_DELETE / DD_REJECT) | read "Treat source rows as" in the SESSION too |
| Sequence Generator | IDENTITY column or max(key) + row_number() | NEXTVAL gaps and reuse differ |
| Normalizer | explode / STACK | |
| Rank | ROW_NUMBER / RANK over partition | |
| Stored Procedure, Java, Custom | flag for human review | |
| Mapplet | a view or SQL function, reused | |

## 3. Expression language
| PowerCenter | Databricks SQL | Watch out |
|---|---|---|
| \`IIF(c, a, b)\`, \`DECODE(x, v1, r1, ..., default)\` | \`CASE\` | DECODE(TRUE, ...) is a CASE WHEN chain |
| \`ISNULL(x)\`, \`NVL\` | \`x IS NULL\`, \`coalesce\` | |
| \`SUBSTR(s, start, len)\` | \`substring(s, start, len)\` | both 1-based; start 0 means 1 in PowerCenter; negative start counts from the end |
| \`INSTR(s, t)\`, \`LTRIM/RTRIM\`, \`LPAD/RPAD\`, \`UPPER\` | same names | |
| \`TO_DATE(s, 'YYYY-MM-DD HH24:MI:SS')\`, \`TO_CHAR(d, fmt)\` | \`to_timestamp(s, 'yyyy-MM-dd HH:mm:ss')\`, \`date_format\` | translate every format token |
| \`SYSDATE\`, \`SESSSTARTTIME\` | \`current_timestamp()\` / a job parameter | SESSSTARTTIME is constant for the whole run |
| \`ADD_TO_DATE(d, 'DD', n)\`, \`DATE_DIFF(a, b, 'DD')\` | \`dateadd(DAY, n, d)\`, \`datediff(DAY, b, a)\` | sign and unit |
| \`IS_DATE\`, \`IS_NUMBER\` | \`try_to_timestamp(...) IS NOT NULL\`, \`try_cast(...) IS NOT NULL\` | |
| \`REG_MATCH\`, \`REG_REPLACE\`, \`REG_EXTRACT\` | \`RLIKE\` (anchored), \`regexp_replace\`, \`regexp_extract\` | REG_MATCH matches the whole string |
| \`ERROR('msg')\`, \`ABORT('msg')\` | \`raise_error('msg')\` | |

## 4. Sessions and workflows
Write a short Lakeflow Jobs outline: one task per session, dependencies from \`WORKFLOWLINK\` (with their
\`CONDITION\`, for example \`$s_x.Status = SUCCEEDED\`), schedule from the scheduler settings, and the parameter file
values as job parameters. Do not invent schedules.

## 5. Before you finish
List: sources and targets to map to Unity Catalog, parameters, every transformation converted or flagged, assumptions
(row order, lookup match policy, aggregator last-row ports, case sensitivity), and the checks a reviewer should run
(target row counts, key uniqueness, totals). Never claim it is verified.
`;

const TSQL_SKILL = `---
name: tsql-to-databricks-sql
description: Convert Microsoft SQL Server T-SQL (views, stored procedures, functions, SSIS Execute SQL statements, SQL Agent steps) into Databricks SQL, and flag behaviour that changes on Databricks. Use when the input is T-SQL or the user mentions SQL Server, Synapse dedicated pools or Azure SQL.
---

# T-SQL → Databricks SQL

Genie Migrate converts T-SQL too. Use this skill when you convert by hand or with an agent, or to review a conversion.

## Rewrite
| T-SQL | Databricks SQL |
|---|---|
| \`SELECT TOP (n)\` | \`... LIMIT n\` (keep the ORDER BY) |
| \`ISNULL(a, b)\` | \`coalesce(a, b)\` |
| \`GETDATE()\`, \`SYSDATETIME()\`, \`GETUTCDATE()\` | \`current_timestamp()\` (check the session time zone) |
| \`DATEADD(day, n, d)\`, \`DATEDIFF(day, a, b)\` | \`dateadd(DAY, n, d)\`, \`datediff(DAY, a, b)\` |
| \`CONVERT(varchar(8), d, 112)\`, other style codes | \`date_format(d, 'yyyyMMdd')\` (translate each style code) |
| \`CAST(x AS NVARCHAR(50))\`, \`VARCHAR(MAX)\`, \`BIT\`, \`DATETIME2\`, \`MONEY\` | \`STRING\`, \`STRING\`, \`BOOLEAN\`, \`TIMESTAMP\`, \`DECIMAL(19,4)\` |
| string \`+\` | \`concat()\` or \`||\` (concat returns NULL if any input is NULL, like T-SQL with CONCAT_NULL_YIELDS_NULL) |
| \`#temp\`, \`@table\` variables | CTEs or temporary views; a sandbox table if it must persist across statements |
| \`IDENTITY(1,1)\` | \`GENERATED ALWAYS AS IDENTITY\` |
| \`MERGE ... WHEN NOT MATCHED BY SOURCE\` | supported in Databricks MERGE |
| \`WITH (NOLOCK)\`, other table hints | remove |
| \`DECLARE\`, \`IF\`, \`WHILE\`, \`TRY/CATCH\`, procedures | SQL scripting (\`BEGIN ... END\`, \`DECLARE\`, \`IF\`, \`WHILE\`, handlers) or \`CREATE PROCEDURE\` where the warehouse supports them; otherwise a notebook or job task |
| \`@@ROWCOUNT\`, \`SCOPE_IDENTITY()\`, cursors | redesign set-based; flag for review |

## Behaviour that changes (flag every case you find)
- **Collation.** SQL Server is usually case-insensitive (\`*_CI_AS\`); Databricks compares strings case-sensitively by
  default. Joins, WHERE, GROUP BY and DISTINCT on strings can change results. Use lower() on both sides or a
  case-insensitive collation (\`UTF8_LCASE\`), and say which.
- **Integer division.** \`int / int\` truncates in T-SQL; \`/\` returns a decimal in Databricks. Use \`div\` or cast.
- **LEN** ignores trailing spaces; \`length\` counts them. Use \`length(rtrim(x))\`.
- **Empty string vs NULL** and **trailing spaces in comparisons** (T-SQL pads with spaces when comparing).
- **ROW_NUMBER ties.** If the ORDER BY is not unique, the legacy result was non-deterministic too: add a tie-breaker
  and say which one.
- **Implicit conversions** (string to date or number) fail or return NULL differently: use \`try_cast\` deliberately.

## Before you finish
List: objects created, tables to map, every flagged behaviour change, and the checks a reviewer should run (row counts,
distinct keys, totals, a sample of changed rows against legacy). Never claim it is verified.
`;

export const STARTER_SKILLS: StarterSkill[] = [
  { name: 'alteryx-to-databricks', files: { 'SKILL.md': ALTERYX_SKILL, 'reference/tool-map.md': ALTERYX_TOOLS } },
  { name: 'informatica-powercenter-to-databricks', files: { 'SKILL.md': INFORMATICA_SKILL } },
  { name: 'tsql-to-databricks-sql', files: { 'SKILL.md': TSQL_SKILL } },
];
