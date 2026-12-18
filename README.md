# BigQuery Pre-Upload QC Check (Google Apps Script)

A Google Sheets script that runs quality-control checks on the **FINAL** tab of a polling-place sheet before it is uploaded to BigQuery. It catches the formatting and data problems that would otherwise break the upload or the join to the voter universe.

One **Run QC** handles every kind of location, even on the same sheet. Each row's `location_type` decides which rules it gets:

| `location_type` | Rules | What a row is |
|---|---|---|
| `precinct-assigned` | Precinct rules | One row per precinct. Several precincts can share one polling location. |
| `vote center`, `dropbox`, `early vote` | Vote center rules | One row per location for each type. Any voter can use it. |

Everything else, such as address, ZIP, image link and duplicate checks, applies to every row.

---

## Install (copy and paste)

1. Copy the script to your clipboard:
   ```bash
   pbcopy < ~/ml/polling-image-final-tab-qc/QC_Check.gs
   ```
2. Open the Google Sheet, then go to **Extensions → Apps Script**.
3. Make sure only **one** file in the **Files** list contains the QC script. Select everything in that file, delete it, paste the script in, and click **Save** (the disk icon). Apps Script treats all files in a project as one program, so a second copy causes `SyntaxError: Identifier 'QC_CONFIG' has already been declared`.
4. Reload the spreadsheet. A **QC Check** menu appears next to **Help**.
5. The first time you run it, Google asks you to authorize the script. It only reads and writes this spreadsheet.

To update to a newer version, repeat steps 1–3. The new paste replaces the old script completely.

---

## Usage

```
QC Check
 ├─ Run QC
 └─ Clear QC highlights
```

Each run:

1. Reads every cell on the `FINAL` tab. Row 1 must be the header row.
2. Applies the rules each row's `location_type` calls for.
3. Rewrites the **QC Report** tab, creating it if it doesn't exist:
   - A summary: PASS/FAIL, when it ran, rows checked, how many rows have each location type, and error and warning counts.
   - How many times each rule failed.
   - One line per problem: severity, rule, a **clickable link to the cell**, column, value and how to fix it.
4. Highlights problem cells on `FINAL`:
   - 🟥 light red = **ERROR**
   - 🟨 light yellow = **WARNING**
   - Whole-row problems (blank or duplicate rows) color the whole row.
   - The previous run's highlights are removed first. Only cells that have exactly one of the two QC colors are reset, so other background colors you use stay as they are.
5. Shows a **PASS / FAIL** pop-up.

### Severity

| Severity | Meaning | Effect on result |
|---|---|---|
| **ERROR** | Must be fixed before upload | Any error means the run **FAILS** |
| **WARNING** | Needs a human look, but may be fine | The run can still **PASS** |

---

## Rules

### Columns

Which columns a sheet needs depends on which kinds of rows it has.

| Column | Sheet has precinct-assigned rows | Sheet has vote center, dropbox or early vote rows |
|---|---|---|
| `location_type` | Required | Required |
| `address_id`, `polling_place_county`, `polling_place_name` | Required | Required |
| `polling_place_address_full`, `_line_1`, `_city`, `_state`, `_zip` | Required | Required |
| `image_url` | Required | Required |
| `polling_place_municipal`, `polling_place_name_raw`, `polling_place_address_raw` | Optional | Optional |
| `ts_code`, `ts_match` | Required | |
| `polling_place_precinct_name`, `polling_place_precinct_number` | At least one of the two | |
| `polling_place_precinct_ward` | Optional | |
| `polling_latitude`, `polling_longitude` | | Required |

- **Both kinds of rows on one sheet:** every column in both columns of the table is needed. Cells that don't apply to a row stay blank. For example, a dropbox row has no `ts_code`.
- **Only vote center, dropbox or early vote rows:** the precinct columns (`ts_code`, `ts_match`, precinct name, number and ward) are **not allowed** (error), because a column BigQuery doesn't expect can break the upload.
- **Only precinct-assigned rows:** `polling_latitude` and `polling_longitude` are optional, and their values aren't checked.
- **No `location_type` column:** the QC stops with that one error, because it can't tell which rules apply.

Header checks:

- A missing required column is an **error**. The message says why it's needed, and if a header differs only in capitalization or spacing, for example `Image_URL`, it names the correct header.
- Two columns with the same name is an **error**.
- Extra whitespace in a header, such as a space after `image_url`, is an **error**. This includes the two raw columns' headers.
- Any column not in the table above, or a column with no header, is a **warning**.

### Checks for all rows

| Rule | Severity | Details |
|---|---|---|
| Required value missing | Error | A column this row needs is blank. Shared columns apply to every row; `ts_code` and `ts_match` only to precinct-assigned rows; latitude and longitude only to vote center, dropbox and early vote rows. |
| Blank row | Error | A completely empty row in the middle of the data |
| Spreadsheet error value | Error | `#REF!`, `#N/A`, `#VALUE!`, `#NAME?`, `#DIV/0!`, `#ERROR!`, `#NUM!` or `#NULL!` in **any** cell. Also matches values without the `!`, such as `#REF`. Other rules skip that cell so it is only reported once. |
| Extra whitespace | Error | In any data cell: spaces at the start or end, two spaces in a row, tabs, line breaks or non-breaking spaces. Values in `polling_place_name_raw` and `polling_place_address_raw` are exempt, because they keep the source's original text. |
| County not all caps | Error | `polling_place_county` must be uppercase |
| Polling place name not all caps | Error | `polling_place_name` must be uppercase |
| Not proper case | Error | `address_line_1` and `address_city`. **Lenient:** a value is flagged only when it is entirely uppercase or entirely lowercase. Words containing digits (`1st`, `I-95`) are ignored, and an all-caps value passes if every word is an allowed abbreviation: directions (`N`, `NE`…), highway codes (`US`, `CR`, `SR`, `FM`, `IH`, `SH`, `RR`, `RM`, `I`) or `PO`. |
| Invalid state | Error | Must be a two-letter code in caps: the 50 states, DC, PR, GU, VI, AS or MP |
| Invalid location_type | Error | Must be exactly `precinct-assigned`, `vote center`, `dropbox` or `early vote`, in lowercase. If the value is only capitalized or spaced wrong, like `Dropbox`, the row is still checked as that type. Any other value, or a blank, gets only the checks for all rows until it's fixed. |
| ZIP lost leading zero | Error | ZIP has only 1–4 digits. The message suggests the zero-padded value, e.g. `2134` → `02134`. |
| Invalid ZIP | Error | Anything other than exactly 5 digits, including ZIP+4 |
| ZIP leading zero is only formatting | Warning | The cell displays 5 digits, but the stored number has fewer, e.g. `2134` formatted to show `02134`. 5-digit ZIPs stored as numbers are fine. |
| address_id doesn't match formula | Error | Must equal `UPPER(line_1 & "_" & city & "_" & state & "_" & zip)` |
| address_full doesn't match formula | Error | Must equal `line_1 & ", " & city & ", " & state & " " & zip` |
| image_url not a Cloud Storage link | Error | Must start with `https://storage.googleapis.com/` or `gs://`. A blank, "NO COVERAGE" or `#N/A` value fails. |
| address_id ↔ image_url not 1:1 | Error | Each address_id has exactly one image_url, and each image_url belongs to exactly one address_id |
| Exact duplicate row | Error | Every cell matches an earlier row. The later copy is flagged and the message names the first. |
| Possible duplicate address | Warning | Two different `line_1` values in the same city and ZIP that match once directions and street types are ignored, e.g. `9898 Colfax Ave` vs `9898 E Colfax Ave` |

### `precinct-assigned` rows only

| Rule | Severity | Details |
|---|---|---|
| Precinct missing | Error | The row has neither a precinct name nor a precinct number |
| Placeholder precinct value | Error | Precinct name or number is `ALL`, `N/A`, `NA`, `TBD`, `NONE`, `NULL`, `UNKNOWN`, `-`, `--`, `0` or `?` |
| ts_code blank / duplicate | Error | Every precinct-assigned row needs a ts_code, and no two may share one. Each duplicate lists the other rows. The format isn't checked, because it varies too much between states. |
| ts_match is not "match" | Error | Must be "match" in any capitalization (`match`, `Match`, `MATCH`) |

### `vote center`, `dropbox` and `early vote` rows only

| Rule | Severity | Details |
|---|---|---|
| Precinct value on non-precinct row | Error | `ts_code`, `ts_match`, precinct name, number or ward is filled in. These must be blank. A filled value usually means the `location_type` is wrong. |
| Column not allowed | Error | Only when the sheet has no precinct-assigned rows at all: a precinct-only column is present. Reported once per column, not on every row. |
| Duplicate address_id | Error | The same address_id appears twice with the same `location_type`. The same address under different types, such as a library that's both a `dropbox` and an `early vote` site, is fine. Each duplicate lists the other rows. |
| Coordinate not a number | Error | Latitude and longitude must be plain decimals such as `39.7392` or `-104.9903`. No degree symbols, letters or commas. |
| Coordinate out of range | Error | Latitude outside -90 to 90, or longitude outside -180 to 180. If swapping the two would put the point in the US, the message says they look swapped. |
| Coordinates outside US | Warning | The point is outside every US area. The check allows Alaska including the Aleutians, Hawaii, PR, USVI, Guam, the Northern Mariana Islands and American Samoa. The message points out a likely missing minus sign on the longitude. |

---

## Where the rules came from

- **Base rules:** defined by the data team for the 2026 General Election EDay Polling Images upload.
- **Checks added from past upload problems:** taken from data-team comments on the state sections of the Asana project *2026 General Election EDay Polling Images*. Those comments flagged these problems:
  - ts_codes of `#REF` (NY), which became the spreadsheet-error check
  - `ALL` as a precinct number (KY), which became the placeholder check
  - badly formatted ts_codes (KY), which this script doesn't check, because formats vary by state and are checked by other means
  - fully duplicated rows (AL, VA), which became the exact-duplicate-row check
  - the same location entered with two spellings (CO), which became the near-duplicate address warning

  Problems that need data outside the sheet, such as voters dropped because their precinct wasn't matched (MS), can't be checked here and should still be checked in BigQuery.

---

## Changing the rules

Everything you're likely to change is in the **CONFIGURATION** section at the top of `QC_Check.gs`:

| To change… | Edit |
|---|---|
| Tab names or highlight colors | `QC_CONFIG` |
| Allowed location types, and which rules each one gets | `RULES_BY_LOCATION_TYPE` |
| Columns every sheet needs, or may have | `SHARED_REQUIRED_COLUMNS`, `SHARED_OPTIONAL_COLUMNS` |
| Columns for precinct-assigned rows only | `PRECINCT_ASSIGNED_ONLY_COLUMNS` |
| Columns vote center, dropbox and early vote rows need | `VOTE_CENTER_REQUIRED_COLUMNS` |
| Columns where extra spaces are allowed | `COLUMNS_ALLOWING_EXTRA_WHITESPACE` |
| Valid state codes | `VALID_STATE_CODES` |
| Words allowed in all caps in addresses | `ALLOWED_UPPERCASE_ADDRESS_WORDS` |
| Precinct placeholder values | `PRECINCT_PLACEHOLDER_VALUES` |
| Accepted image link formats | `GOOGLE_STORAGE_URL_PATTERN` |
| US coordinate boxes | `US_COORDINATE_BOXES` |

### How the code is organized

| Section | What it does |
|---|---|
| `onOpen()` | Builds the menu |
| `runQc()` | Menu action. Reads FINAL, runs the checks, then writes highlights, the report and the pop-up. |
| `checkLocations_()` | **All rule logic.** It takes plain arrays and returns a list of issues, and never touches the spreadsheet, so it can be tested outside Google Sheets. |
| `buildColumnSpec_()` | Works out which columns are required, optional or not allowed, from the kinds of rows on the sheet |
| `check…_()` functions | One function per rule or group of rules |
| `clearQcHighlights_()`, `applyQcHighlights_()`, `writeQcReport_()` | Spreadsheet output |

To add a rule, write a `check…_()` function that pushes `makeIssue_(severity, ruleName, rowIndex, colIndex, columnName, value, message)` onto `issues`. Then call it from `checkLocations_()`. If only one kind of row should get it, call it inside the `if (isPrecinctRow)` or `if (isVoteCenterRow)` block there.

---

## Testing

`tests/` has three Node scripts that run the rule logic on sample data with problems planted on purpose, without Google Sheets:

```bash
cd ~/ml/polling-image-final-tab-qc
node tests/test_precinct_assigned.js   # a sheet of precinct-assigned rows
node tests/test_vote_center.js         # a sheet of vote center and early vote rows
node tests/test_mixed.js               # both kinds on one sheet, plus column rules by sheet makeup
```

Each one prints every issue found, as row, severity, rule, column and message, so you can check that each planted problem was caught. They print results but don't yet report pass or fail on their own. Rerun them after any rule change.

---

## Notes and limitations

- **Values are read as displayed.** A ZIP formatted as text shows `02134`, while the same ZIP stored as a number shows `2134` and is flagged for its missing digit. A 5-digit ZIP such as `43215` passes either way. Formula results are checked, not the formulas themselves.
- **One bad location can flag many rows.** With precinct-assigned rows, if one location has two different image_urls, every row for that location is flagged so you can see every row that needs fixing.
- **The report is rewritten every run.** Don't keep notes on the QC Report tab.
- **The rule logic was tested in Node** with sample data for precinct-assigned rows, vote center-type rows, and both on one sheet. The menu, highlighting and report run only inside Google Sheets, so check them on a real FINAL tab after installing.
