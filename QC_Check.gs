/**
 * =============================================================================
 * BigQuery Pre-Upload QC Check
 * =============================================================================
 *
 * Runs quality-control checks on the "FINAL" tab before it is uploaded to
 * BigQuery. Adds a "QC Check" menu to the spreadsheet:
 *
 *   QC Check
 *    ├─ Run QC
 *    └─ Clear QC highlights
 *
 * One run handles every kind of location. Each row's location_type column
 * decides which rules apply to it:
 *
 *   precinct-assigned                  → precinct rules (ts_code, ts_match,
 *                                        precinct name or number)
 *   vote center, dropbox, early vote   → vote center rules (latitude and
 *                                        longitude, one row per location)
 *
 * Every other rule (address, ZIP, image link, duplicates...) applies to all
 * rows. The mapping is set in RULES_BY_LOCATION_TYPE under CONFIGURATION.
 *
 * What a run does:
 *   1. Reads every cell on the FINAL tab.
 *   2. Applies the rules each row's location_type calls for.
 *   3. Writes every problem found to a "QC Report" tab (created if missing,
 *      fully rewritten on every run).
 *   4. Highlights problem cells on FINAL: red = ERROR, yellow = WARNING.
 *      Highlights from the previous run are removed first. Only cells that
 *      have exactly one of the two QC colors are reset, so any other
 *      background colors you use on FINAL are left alone.
 *   5. Shows a PASS / FAIL pop-up with the error and warning counts.
 *
 * Severity:
 *   ERROR   = must be fixed before upload. Any error makes the run FAIL.
 *   WARNING = worth a human look, but may be fine. Warnings alone still PASS.
 *
 * INSTALL (copy and paste):
 *   1. Open the Google Sheet → Extensions → Apps Script.
 *   2. Make sure only ONE file contains this script. Apps Script treats all
 *      files in a project as one program, so a second copy causes
 *      "Identifier 'QC_CONFIG' has already been declared".
 *   3. Select everything in that file, delete it, and paste this whole file in.
 *   4. Click Save (disk icon), then reload the spreadsheet tab.
 *   5. A "QC Check" menu appears next to Help. The first run asks you to
 *      authorize the script. It only touches this spreadsheet.
 * =============================================================================
 */


// =============================================================================
// CONFIGURATION
// =============================================================================

/** Tab names and highlight colors. Change these here if they ever change. */
const QC_CONFIG = {
  dataSheetName: 'FINAL',
  reportSheetName: 'QC Report',
  // Light red / light yellow. They must be lowercase 6-digit hex values,
  // because that is the format getBackgrounds() returns. The reset step
  // compares against these exact strings.
  errorColor: '#f4c7c3',
  warningColor: '#fce8b2',
  // How many other row numbers to list in "duplicate of rows ..." messages
  // before shortening the list with "…".
  maxRowsListedInMessage: 10,
};

const SEVERITY = {
  ERROR: 'ERROR',
  WARNING: 'WARNING',
};

/** The two sets of row rules. Every location_type maps to one of them. */
const ROW_RULES = {
  PRECINCT_ASSIGNED: 'precinct-assigned rules',
  VOTE_CENTER: 'vote center rules',
};

/**
 * The only values allowed in location_type, and which rules each one gets.
 * Values must match exactly, including lowercase letters and the hyphen.
 * A value that differs only in capitalization or surrounding spaces (e.g.
 * "Dropbox") is reported as an error, but the row is still checked with the
 * rules it was clearly meant to have, so one typo doesn't hide other problems.
 */
const RULES_BY_LOCATION_TYPE = new Map([
  ['precinct-assigned', ROW_RULES.PRECINCT_ASSIGNED],
  ['vote center', ROW_RULES.VOTE_CENTER],
  ['dropbox', ROW_RULES.VOTE_CENTER],
  ['early vote', ROW_RULES.VOTE_CENTER],
]);

/**
 * Columns every sheet must have, with a value in every row.
 * location_type is the most important: without it the QC can't tell which
 * rules apply, so a sheet missing it is stopped with a single error.
 */
const SHARED_REQUIRED_COLUMNS = [
  'address_id',
  'polling_place_county',
  'polling_place_name',
  'polling_place_address_full',
  'polling_place_address_line_1',
  'polling_place_address_city',
  'polling_place_address_state',
  'polling_place_address_zip',
  'image_url',
  'location_type',
];

/**
 * Columns any sheet may have. Their values are not checked, except by the
 * all-cells checks (extra whitespace, spreadsheet errors).
 */
const SHARED_OPTIONAL_COLUMNS = [
  'polling_place_municipal',
  'polling_place_name_raw',
  'polling_place_address_raw',
];

/**
 * Columns that belong to precinct-assigned rows only.
 *
 * required:      needed when the sheet has any precinct-assigned rows, and
 *                every precinct-assigned row needs a value.
 * atLeastOneOf:  when the sheet has precinct-assigned rows, at least one of
 *                these columns must exist, and every precinct-assigned row
 *                needs a value in at least one of them.
 * optional:      may be present when the sheet has precinct-assigned rows.
 *
 * On other rows (vote center, dropbox, early vote) all of these must be blank.
 * If the sheet has NO precinct-assigned rows, these columns are not allowed at
 * all, because a column BigQuery doesn't expect can break the upload.
 */
const PRECINCT_ASSIGNED_ONLY_COLUMNS = {
  required: ['ts_code', 'ts_match'],
  atLeastOneOf: ['polling_place_precinct_name', 'polling_place_precinct_number'],
  optional: ['polling_place_precinct_ward'],
};

/**
 * Columns that vote center, dropbox and early vote rows need. Required when
 * the sheet has any such rows, and checked on those rows only. On a sheet with
 * only precinct-assigned rows they are optional and not checked.
 */
const VOTE_CENTER_REQUIRED_COLUMNS = [
  'polling_latitude',
  'polling_longitude',
];

/**
 * Columns whose values are not checked for extra whitespace. They keep the
 * source's original text, so stray spaces and line breaks are expected.
 * Spreadsheet errors such as #REF! are still reported in these columns.
 */
const COLUMNS_ALLOWING_EXTRA_WHITESPACE = new Set([
  'polling_place_name_raw',
  'polling_place_address_raw',
]);

/**
 * Rough boxes (latitude and longitude ranges) covering US states and
 * territories. A coordinate outside all of them gets a WARNING. The boxes
 * are generous on purpose: this catches a missing minus sign or swapped
 * values, not a point in the wrong county.
 */
const US_COORDINATE_BOXES = [
  // 50 states + DC + PR + USVI (Alaska's mainland, Hawaii, Puerto Rico included).
  { name: 'US', minLat: 17, maxLat: 72, minLon: -180, maxLon: -64 },
  // Alaska's western Aleutian Islands, across the 180° line.
  { name: 'Aleutians', minLat: 50, maxLat: 56, minLon: 172, maxLon: 180 },
  // Guam and the Northern Mariana Islands.
  { name: 'Guam/CNMI', minLat: 13, maxLat: 21, minLon: 144, maxLon: 147 },
  // American Samoa.
  { name: 'American Samoa', minLat: -15, maxLat: -10, minLon: -172, maxLon: -168 },
];

/** Valid two-letter codes: the 50 states, DC, and the inhabited US territories. */
const VALID_STATE_CODES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
  'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
  'DC', 'PR', 'GU', 'VI', 'AS', 'MP',
]);

/**
 * Words that are correctly written in ALL CAPS inside an address.
 * The lenient proper-case check doesn't flag an all-caps value when every word
 * in it is on this list (for example "US Hwy" is fine, but "US HWY" is not,
 * because HWY isn't on the list).
 */
const ALLOWED_UPPERCASE_ADDRESS_WORDS = new Set([
  // Directions
  'N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW',
  // Highway / road designators
  'US', 'CR', 'SR', 'FM', 'IH', 'SH', 'RR', 'RM', 'I',
  // PO Box
  'PO',
]);

/**
 * Values that mean "we don't really know the precinct" and must not be used
 * as a precinct name or number. Compared after trimming, ignoring case.
 */
const PRECINCT_PLACEHOLDER_VALUES = new Set([
  'ALL', 'N/A', 'NA', 'TBD', 'NONE', 'NULL', 'UNKNOWN', '-', '--', '0', '?',
]);

/**
 * Matches spreadsheet error values such as #REF!, #N/A, #VALUE!, #NAME?,
 * #DIV/0!, #ERROR!, #NUM!, #NULL!. The trailing ! or ? is optional because
 * values pasted as plain text sometimes lose it (e.g. "#REF").
 */
const SPREADSHEET_ERROR_PATTERN = /^#(REF|N\/A|VALUE|NAME|DIV\/0|ERROR|NUM|NULL|SPILL|CALC)[!?]?$/i;

/** Accepted image_url forms: an https Cloud Storage link or a gs:// path. */
const GOOGLE_STORAGE_URL_PATTERN = /^(https:\/\/storage\.googleapis\.com\/|gs:\/\/)\S+$/;

/**
 * Street-type and direction words removed when looking for near-duplicate
 * addresses, so that "9898 COLFAX AVE" and "9898 E Colfax Avenue" are treated
 * as the same street.
 */
const ADDRESS_NOISE_WORDS = new Set([
  // Directions
  'N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW',
  'NORTH', 'SOUTH', 'EAST', 'WEST', 'NORTHEAST', 'NORTHWEST', 'SOUTHEAST', 'SOUTHWEST',
  // Street types, full and abbreviated
  'ST', 'STREET', 'AVE', 'AV', 'AVENUE', 'BLVD', 'BOULEVARD', 'DR', 'DRIVE',
  'RD', 'ROAD', 'LN', 'LANE', 'CT', 'COURT', 'PL', 'PLACE', 'PKWY', 'PARKWAY',
  'HWY', 'HIGHWAY', 'CIR', 'CIRCLE', 'TER', 'TERRACE', 'TRL', 'TRAIL',
  'WAY', 'WY', 'SQ', 'SQUARE', 'FWY', 'FREEWAY',
]);


// =============================================================================
// MENU
// =============================================================================

/**
 * Runs automatically whenever the spreadsheet is opened, and adds the menu.
 * (Reload the spreadsheet after pasting the script in to make the menu appear.)
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('QC Check')
    .addItem('Run QC', 'runQc')
    .addSeparator()
    .addItem('Clear QC highlights', 'clearQcHighlightsMenuAction')
    .addToUi();
}


// =============================================================================
// ENTRY POINTS (called from the menu)
// =============================================================================

/**
 * Menu action: read FINAL, run every check, write the report, highlight the
 * cells, and show the result.
 */
function runQc() {
  const ui = SpreadsheetApp.getUi();
  const dataSheet = getDataSheetOrAlert_();
  if (!dataSheet) return;

  const dataRange = dataSheet.getDataRange();
  // Display values are what you see in the cell (e.g. "#REF!", "02134" if the
  // cell is formatted as text). Raw values keep the real type, which tells us
  // whether a ZIP is a number whose leading zero exists only in its formatting.
  const allDisplayValues = dataRange.getDisplayValues();
  const allRawValues = dataRange.getValues();

  if (allDisplayValues.length < 2) {
    ui.alert('The ' + QC_CONFIG.dataSheetName + ' tab has no data rows to check.');
    return;
  }

  const headers = allDisplayValues[0];
  const displayRows = allDisplayValues.slice(1);
  const rawRows = allRawValues.slice(1);

  const issues = checkLocations_(headers, displayRows, rawRows);
  const locationTypeSummary = describeLocationTypeCounts_(headers, displayRows);

  // Sort so the report reads top-to-bottom: errors first, then by row.
  issues.sort(function (a, b) {
    if (a.severity !== b.severity) return a.severity === SEVERITY.ERROR ? -1 : 1;
    return a.sheetRow - b.sheetRow;
  });

  clearQcHighlights_(dataSheet);
  applyQcHighlights_(dataSheet, issues, headers.length);
  writeQcReport_(dataSheet, locationTypeSummary, issues, displayRows.length);

  const errorCount = issues.filter(function (i) { return i.severity === SEVERITY.ERROR; }).length;
  const warningCount = issues.length - errorCount;
  const passed = errorCount === 0;

  ui.alert(
    passed ? 'QC PASSED ✅' : 'QC FAILED ❌',
    'Rows checked: ' + displayRows.length + '\n' +
      'Location types: ' + locationTypeSummary + '\n' +
      'Errors: ' + errorCount + '\n' +
      'Warnings: ' + warningCount + '\n\n' +
      (issues.length > 0
        ? 'See the "' + QC_CONFIG.reportSheetName + '" tab for details.'
        : 'No issues found.'),
    ui.ButtonSet.OK
  );
}

/** Menu action: remove QC highlights from FINAL without running a check. */
function clearQcHighlightsMenuAction() {
  const dataSheet = getDataSheetOrAlert_();
  if (!dataSheet) return;
  clearQcHighlights_(dataSheet);
  SpreadsheetApp.getUi().alert('QC highlights removed from the ' + QC_CONFIG.dataSheetName + ' tab.');
}


// =============================================================================
// ALL CHECKS
// =============================================================================

/**
 * Applies every rule. Each row's location_type decides whether it gets the
 * precinct-assigned rules, the vote center rules, or (if location_type is
 * blank or not recognized) only the rules shared by all rows.
 * This function only reads the arrays passed in and returns a list of issues;
 * it never touches the spreadsheet. Keeping it separate makes the rules easy
 * to read and to test.
 *
 * @param {string[]}   headers      Row 1 of FINAL, as displayed.
 * @param {string[][]} displayRows  Data rows (row 2 onward), as displayed.
 * @param {Array[]}    rawRows      Same rows, with real types (number, Date...).
 * @return {Object[]} Issue list. See makeIssue_() for the fields.
 */
function checkLocations_(headers, displayRows, rawRows) {
  const issues = [];
  const columnIndex = buildColumnIndex_(headers);

  // Without location_type there is no way to tell which rules apply, so stop
  // with one clear error instead of guessing and producing a pile of
  // misleading ones.
  if (!columnIndex.has('location_type')) {
    issues.push(makeIssue_(SEVERITY.ERROR, 'Missing column', -1, -1, 'location_type', '',
      'Required column "location_type" not found.' + describeNearMatchHeader_(headers, 'location_type') +
      ' The QC uses it to decide which rules apply to each row, so no other checks were run.'));
    return issues;
  }

  // Shorthand: the column position (0-based), or -1 if the column is missing.
  // Every rule below skips itself when a column it needs is missing; a missing
  // column that matters is reported by checkHeaders_.
  const col = function (name) {
    return columnIndex.has(name) ? columnIndex.get(name) : -1;
  };
  const C = {
    addressId: col('address_id'),
    county: col('polling_place_county'),
    precinctName: col('polling_place_precinct_name'),
    precinctNumber: col('polling_place_precinct_number'),
    tsCode: col('ts_code'),
    tsMatch: col('ts_match'),
    name: col('polling_place_name'),
    addressFull: col('polling_place_address_full'),
    line1: col('polling_place_address_line_1'),
    city: col('polling_place_address_city'),
    state: col('polling_place_address_state'),
    zip: col('polling_place_address_zip'),
    imageUrl: col('image_url'),
    locationType: col('location_type'),
    latitude: col('polling_latitude'),
    longitude: col('polling_longitude'),
  };

  // ---- All-cells checks (every column, every row) ---------------------------
  // spreadsheetErrorCells holds "row,col" keys for cells containing #REF! etc.
  // The column-specific rules skip those cells, so a single #REF! produces one
  // clear issue instead of four or five confusing ones.
  const spreadsheetErrorCells = new Set();
  const blankRowIndexes = new Set();

  displayRows.forEach(function (row, rowIndex) {
    if (row.every(function (cell) { return cell === ''; })) {
      blankRowIndexes.add(rowIndex);
      issues.push(makeIssue_(SEVERITY.ERROR, 'Blank row', rowIndex, -1, '', '',
        'Row is completely empty. Delete it so it doesn\'t upload as an empty record.'));
      return;
    }
    row.forEach(function (cellValue, colIndex) {
      const header = headers[colIndex];
      if (SPREADSHEET_ERROR_PATTERN.test(cellValue.trim())) {
        spreadsheetErrorCells.add(rowIndex + ',' + colIndex);
        issues.push(makeIssue_(SEVERITY.ERROR, 'Spreadsheet error value', rowIndex, colIndex, header, cellValue,
          'Cell contains a spreadsheet error. Fix the formula or remove the row.'));
      }
      // Raw columns keep the source's original text, so spacing is left alone.
      const whitespaceProblem = COLUMNS_ALLOWING_EXTRA_WHITESPACE.has(header.trim())
        ? ''
        : describeWhitespaceProblem_(cellValue);
      if (whitespaceProblem) {
        issues.push(makeIssue_(SEVERITY.ERROR, 'Extra whitespace', rowIndex, colIndex, header,
          JSON.stringify(cellValue), whitespaceProblem));
      }
    });
  });

  /** Returns the cell value, or null if this cell should be skipped. */
  const usable = function (row, rowIndex, colIndex) {
    if (colIndex < 0) return null;
    if (spreadsheetErrorCells.has(rowIndex + ',' + colIndex)) return null;
    return row[colIndex];
  };

  // ---- Decide which rules each row gets --------------------------------------
  // rowRules[i] is ROW_RULES.PRECINCT_ASSIGNED, ROW_RULES.VOTE_CENTER, or null
  // (blank row, or location_type blank / not recognized: shared rules only).
  const rowRules = displayRows.map(function (row, rowIndex) {
    if (blankRowIndexes.has(rowIndex)) return null;
    return rulesForLocationType_(usable(row, rowIndex, C.locationType));
  });
  const sheetHasPrecinctRows = rowRules.indexOf(ROW_RULES.PRECINCT_ASSIGNED) >= 0;
  const sheetHasVoteCenterRows = rowRules.indexOf(ROW_RULES.VOTE_CENTER) >= 0;

  // ---- Column-level checks (header row) -------------------------------------
  // Which columns are required or allowed depends on which kinds of rows the
  // sheet has, so the column layout is built from what was found above.
  const columnSpec = buildColumnSpec_(sheetHasPrecinctRows, sheetHasVoteCenterRows);
  checkHeaders_(headers, columnIndex, columnSpec, issues);

  // Every column that belongs to precinct-assigned rows only.
  const precinctOnlyColumnNames = PRECINCT_ASSIGNED_ONLY_COLUMNS.required.concat(
    PRECINCT_ASSIGNED_ONLY_COLUMNS.atLeastOneOf, PRECINCT_ASSIGNED_ONLY_COLUMNS.optional);

  // ---- Per-row checks -------------------------------------------------------
  displayRows.forEach(function (row, rowIndex) {
    if (blankRowIndexes.has(rowIndex)) return;
    const rowRule = rowRules[rowIndex];
    const isPrecinctRow = rowRule === ROW_RULES.PRECINCT_ASSIGNED;
    const isVoteCenterRow = rowRule === ROW_RULES.VOTE_CENTER;

    // Required values must not be blank. Shared columns apply to every row;
    // the rest only to rows of the matching kind.
    let requiredForThisRow = SHARED_REQUIRED_COLUMNS;
    if (isPrecinctRow) requiredForThisRow = requiredForThisRow.concat(PRECINCT_ASSIGNED_ONLY_COLUMNS.required);
    if (isVoteCenterRow) requiredForThisRow = requiredForThisRow.concat(VOTE_CENTER_REQUIRED_COLUMNS);
    requiredForThisRow.forEach(function (name) {
      const value = usable(row, rowIndex, col(name));
      if (value !== null && value.trim() === '') {
        issues.push(makeIssue_(SEVERITY.ERROR, 'Required value missing', rowIndex, col(name), name, '',
          name + ' is blank.'));
      }
    });

    // Location type: one of the allowed values, spelled exactly.
    const locationType = usable(row, rowIndex, C.locationType);
    // Blank is reported by the required-value check above.
    if (locationType && locationType.trim() !== '' && !RULES_BY_LOCATION_TYPE.has(locationType)) {
      const normalizedLocationType = locationType.trim().toLowerCase();
      const locationTypeHint = RULES_BY_LOCATION_TYPE.has(normalizedLocationType)
        ? 'Should be "' + normalizedLocationType + '".'
        : 'Must be one of: ' + Array.from(RULES_BY_LOCATION_TYPE.keys()).join(', ') +
          '. Until it is fixed, this row only gets the checks shared by all location types.';
      issues.push(makeIssue_(SEVERITY.ERROR, 'Invalid location_type', rowIndex, C.locationType,
        'location_type', locationType, locationTypeHint));
    }

    // Precinct-assigned rows: precinct name / number present, no placeholders,
    // and ts_match says "match".
    if (isPrecinctRow) {
      checkPrecinctNameOrNumber_(row, rowIndex, C, usable, issues);

      const tsMatch = usable(row, rowIndex, C.tsMatch);
      if (tsMatch && tsMatch.trim().toLowerCase() !== 'match') {
        issues.push(makeIssue_(SEVERITY.ERROR, 'ts_match is not "match"', rowIndex, C.tsMatch,
          'ts_match', tsMatch, 'Every precinct-assigned row must say "match".'));
      }
    }

    // Vote center / dropbox / early vote rows: precinct columns must be blank,
    // and coordinates must be valid. Columns already reported as "not allowed"
    // are skipped, so one stray column doesn't produce an error on every row.
    if (isVoteCenterRow) {
      precinctOnlyColumnNames.forEach(function (name) {
        if (columnSpec.forbidden.indexOf(name) >= 0) return;
        const value = usable(row, rowIndex, col(name));
        if (value && value.trim() !== '') {
          issues.push(makeIssue_(SEVERITY.ERROR, 'Precinct value on non-precinct row', rowIndex, col(name), name, value,
            name + ' must be blank when location_type is "' + locationType.trim().toLowerCase() +
            '". If this row is really precinct-assigned, fix location_type instead.'));
        }
      });
      checkCoordinates_(row, rowIndex, C, usable, issues);
    }

    // County: all caps.
    const county = usable(row, rowIndex, C.county);
    if (county && county !== county.toUpperCase()) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'County not all caps', rowIndex, C.county,
        'polling_place_county', county, 'Should be "' + county.toUpperCase() + '".'));
    }

    // Polling place name: all caps.
    const placeName = usable(row, rowIndex, C.name);
    if (placeName && placeName !== placeName.toUpperCase()) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Polling place name not all caps', rowIndex, C.name,
        'polling_place_name', placeName, 'Should be "' + placeName.toUpperCase() + '".'));
    }

    // Address line 1 and city: proper case (lenient).
    [[C.line1, 'polling_place_address_line_1'], [C.city, 'polling_place_address_city']]
      .forEach(function (pair) {
        const value = usable(row, rowIndex, pair[0]);
        if (value && !isProperCaseLenient_(value)) {
          issues.push(makeIssue_(SEVERITY.ERROR, 'Not proper case', rowIndex, pair[0], pair[1], value,
            'Value is all uppercase or all lowercase. Use proper case (e.g. "123 Main St").'));
        }
      });

    // State: valid two-letter code in caps.
    const state = usable(row, rowIndex, C.state);
    if (state && !VALID_STATE_CODES.has(state)) {
      const hint = VALID_STATE_CODES.has(state.trim().toUpperCase())
        ? 'Should be "' + state.trim().toUpperCase() + '".'
        : 'Must be a two-letter state abbreviation in caps (e.g. "OH").';
      issues.push(makeIssue_(SEVERITY.ERROR, 'Invalid state', rowIndex, C.state,
        'polling_place_address_state', state, hint));
    }

    // ZIP: exactly 5 digits, stored as text or as a number.
    checkZip_(row, rawRows[rowIndex], rowIndex, C.zip, usable, issues);

    // address_id formula.
    checkCombinedField_(row, rowIndex, C, usable, issues, {
      targetCol: C.addressId,
      targetName: 'address_id',
      rule: 'address_id doesn\'t match formula',
      build: function (p) {
        return (p.line1 + '_' + p.city + '_' + p.state + '_' + p.zip).toUpperCase();
      },
      formulaText: 'UPPER(line_1 & "_" & city & "_" & state & "_" & zip)',
    });

    // address_full formula.
    checkCombinedField_(row, rowIndex, C, usable, issues, {
      targetCol: C.addressFull,
      targetName: 'polling_place_address_full',
      rule: 'address_full doesn\'t match formula',
      build: function (p) {
        return p.line1 + ', ' + p.city + ', ' + p.state + ' ' + p.zip;
      },
      formulaText: 'line_1 & ", " & city & ", " & state & " " & zip',
    });

    // image_url: must be a Google Cloud Storage link.
    const imageUrl = usable(row, rowIndex, C.imageUrl);
    if (imageUrl && !GOOGLE_STORAGE_URL_PATTERN.test(imageUrl.trim())) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'image_url not a Cloud Storage link', rowIndex, C.imageUrl,
        'image_url', imageUrl,
        'Must start with https://storage.googleapis.com/ or gs://. "No coverage" locations must not be in the upload.'));
    }
  });

  // ---- Cross-row checks -----------------------------------------------------
  checkTsCodeUnique_(displayRows, C.tsCode, usable, rowRules, issues);
  checkAddressIdUniquePerLocationType_(displayRows, C, usable, rowRules, issues);
  checkAddressIdImageUrlOneToOne_(displayRows, C, usable, blankRowIndexes, issues);
  checkExactDuplicateRows_(displayRows, blankRowIndexes, issues);
  checkNearDuplicateAddresses_(displayRows, C, usable, blankRowIndexes, issues);

  return issues;
}

/**
 * Which rules a location_type value calls for, or null if it is blank, a
 * spreadsheet error (null), or not one of the allowed values. Capitalization
 * and surrounding spaces are ignored here; they are reported separately.
 */
function rulesForLocationType_(locationType) {
  if (locationType === null) return null;
  const normalized = locationType.trim().toLowerCase();
  return RULES_BY_LOCATION_TYPE.has(normalized) ? RULES_BY_LOCATION_TYPE.get(normalized) : null;
}

/**
 * Builds the column layout for this sheet from the kinds of rows it has.
 *
 *   Precinct-assigned rows present → ts_code, ts_match and a precinct name or
 *     number column are required.
 *   Vote center / dropbox / early vote rows present → latitude and longitude
 *     are required.
 *   Only vote center-type rows → precinct columns are not allowed (ERROR).
 *   Only precinct-assigned rows → latitude and longitude are optional.
 *   No recognized rows at all → nothing beyond the shared columns is
 *     required, and nothing is forbidden; the invalid location_type values are
 *     reported row by row instead.
 *
 * requiredBecause explains in the report why a missing column is needed.
 */
function buildColumnSpec_(sheetHasPrecinctRows, sheetHasVoteCenterRows) {
  const precinct = PRECINCT_ASSIGNED_ONLY_COLUMNS;
  const allPrecinctColumns = precinct.required.concat(precinct.atLeastOneOf, precinct.optional);
  const spec = {
    required: SHARED_REQUIRED_COLUMNS.slice(),
    atLeastOneOf: [],
    optional: SHARED_OPTIONAL_COLUMNS.slice(),
    forbidden: [],
    requiredBecause: {},
  };

  if (sheetHasPrecinctRows) {
    spec.required = spec.required.concat(precinct.required);
    spec.atLeastOneOf = precinct.atLeastOneOf.slice();
    spec.optional = spec.optional.concat(precinct.optional);
    precinct.required.forEach(function (name) {
      spec.requiredBecause[name] = 'The sheet has precinct-assigned rows.';
    });
  } else if (sheetHasVoteCenterRows) {
    spec.forbidden = allPrecinctColumns.slice();
  } else {
    spec.optional = spec.optional.concat(allPrecinctColumns);
  }

  if (sheetHasVoteCenterRows) {
    spec.required = spec.required.concat(VOTE_CENTER_REQUIRED_COLUMNS);
    VOTE_CENTER_REQUIRED_COLUMNS.forEach(function (name) {
      spec.requiredBecause[name] = 'The sheet has vote center, dropbox or early vote rows.';
    });
  } else {
    spec.optional = spec.optional.concat(VOTE_CENTER_REQUIRED_COLUMNS);
  }

  return spec;
}

/**
 * "precinct-assigned: 120, dropbox: 4" for the pop-up and report. Counts each
 * non-blank row by its location_type as written (blank shown as "(blank)").
 */
function describeLocationTypeCounts_(headers, displayRows) {
  const locationTypeCol = buildColumnIndex_(headers).get('location_type');
  if (locationTypeCol === undefined) return 'location_type column missing';

  const countsByType = new Map();
  displayRows.forEach(function (row) {
    if (row.every(function (cell) { return cell === ''; })) return;
    const value = row[locationTypeCol].trim() || '(blank)';
    countsByType.set(value, (countsByType.get(value) || 0) + 1);
  });

  const parts = [];
  countsByType.forEach(function (count, value) { parts.push(value + ': ' + count); });
  return parts.length ? parts.join(', ') : 'none';
}



// =============================================================================
// INDIVIDUAL RULES
// =============================================================================

/**
 * Header checks: required columns present, at least one precinct column,
 * no duplicate headers, no extra whitespace in a header, and a warning for
 * any unexpected column.
 */
function checkHeaders_(headers, columnIndex, columnSpec, issues) {
  const known = new Set(
    columnSpec.required.concat(columnSpec.atLeastOneOf, columnSpec.optional)
  );

  // Duplicate header names (after trimming).
  const seen = new Map();
  headers.forEach(function (header, colIndex) {
    const key = header.trim();
    if (key === '') return;
    if (seen.has(key)) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Duplicate column', -1, colIndex, key, header,
        'Column name also used in column ' + columnToLetter_(seen.get(key) + 1) + '.'));
    } else {
      seen.set(key, colIndex);
    }
  });

  // Extra whitespace in a header. The other checks trim headers before
  // comparing them, so without this "image_url " would pass here even though
  // it isn't the exact column name BigQuery expects. A header containing only
  // spaces is skipped, because it is reported below as having no header.
  headers.forEach(function (header, colIndex) {
    if (header.trim() === '') return;
    const whitespaceProblem = describeWhitespaceProblem_(header);
    if (whitespaceProblem) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Extra whitespace in header', -1, colIndex, header.trim(),
        JSON.stringify(header), whitespaceProblem + ' Retype the column name without it.'));
    }
  });

  // Missing required columns. If a column with the same name in different
  // capitalization exists (e.g. "Image_URL"), point to it.
  columnSpec.required.forEach(function (name) {
    if (!columnIndex.has(name)) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Missing column', -1, -1, name, '',
        'Required column "' + name + '" not found.' + describeNearMatchHeader_(headers, name) +
        (columnSpec.requiredBecause[name] ? ' ' + columnSpec.requiredBecause[name] : '')));
    }
  });

  // At least one of a group of columns (precinct name / number). Skipped when
  // the sheet has no precinct-assigned rows.
  if (columnSpec.atLeastOneOf.length > 0) {
    const hasAnyColumnInGroup = columnSpec.atLeastOneOf.some(function (name) {
      return columnIndex.has(name);
    });
    if (!hasAnyColumnInGroup) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Missing column', -1, -1, columnSpec.atLeastOneOf.join(' / '), '',
        'Sheet needs at least one of: ' + columnSpec.atLeastOneOf.join(', ') + '. The sheet has precinct-assigned rows.'));
    }
  }

  // Forbidden columns (ERROR) and other unexpected columns (WARNING).
  const forbidden = new Set(columnSpec.forbidden);
  headers.forEach(function (header, colIndex) {
    const key = header.trim();
    if (forbidden.has(key)) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Column not allowed', -1, colIndex, header, header,
        'This column is only for precinct-assigned rows, and this sheet has none. Remove it before upload.'));
    } else if (!known.has(key)) {
      issues.push(makeIssue_(SEVERITY.WARNING, 'Unexpected column', -1, colIndex, header, header,
        key === ''
          ? 'Column has no header. Remove it or name it.'
          : 'Not one of the expected column names. Rename it or remove it before upload.'));
    }
  });
}

/**
 * Each row needs a precinct name or number, and neither may be a placeholder
 * like "ALL" or "N/A".
 */
function checkPrecinctNameOrNumber_(row, rowIndex, C, usable, issues) {
  const precinctColumns = [
    [C.precinctName, 'polling_place_precinct_name'],
    [C.precinctNumber, 'polling_place_precinct_number'],
  ].filter(function (pair) { return pair[0] >= 0; });

  if (precinctColumns.length === 0) return; // Reported as a missing column.

  let hasRealValue = false;
  precinctColumns.forEach(function (pair) {
    const value = usable(row, rowIndex, pair[0]);
    if (value === null || value.trim() === '') return;
    if (PRECINCT_PLACEHOLDER_VALUES.has(value.trim().toUpperCase())) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Placeholder precinct value', rowIndex, pair[0], pair[1], value,
        '"' + value.trim() + '" is a placeholder, not a real precinct. Precinct-assigned rows need a valid precinct.'));
    } else {
      hasRealValue = true;
    }
  });

  // Only report "missing" when no cell was skipped for a spreadsheet error
  // and no placeholder was already reported, to avoid double-reporting.
  const allBlank = precinctColumns.every(function (pair) {
    const value = usable(row, rowIndex, pair[0]);
    return value !== null && value.trim() === '';
  });
  if (!hasRealValue && allBlank) {
    issues.push(makeIssue_(SEVERITY.ERROR, 'Precinct missing', rowIndex, precinctColumns[0][0],
      precinctColumns.map(function (p) { return p[1]; }).join(' / '), '',
      'Row needs a precinct name or a precinct number.'));
  }
}

/**
 * ZIP must be exactly 5 digits. It may be stored as text or as a number.
 *
 * One number case still gets a WARNING: a custom format such as "00000" can
 * make 2134 display as "02134". It looks like 5 digits on the sheet, but the
 * stored value has only 4, so the leading zero could be lost on upload.
 */
function checkZip_(displayRow, rawRow, rowIndex, zipCol, usable, issues) {
  const zip = usable(displayRow, rowIndex, zipCol);
  if (!zip) return; // Blank is reported by the required-value check.

  const rawValue = rawRow[zipCol];
  const trimmed = zip.trim();
  // The smallest number that really has 5 digits is 10000.
  const isNumberWithFewerThan5Digits = typeof rawValue === 'number' && rawValue < 10000;
  const header = 'polling_place_address_zip';

  if (/^\d{1,4}$/.test(trimmed)) {
    const suggestion = ('00000' + trimmed).slice(-5);
    issues.push(makeIssue_(SEVERITY.ERROR, 'ZIP lost leading zero', rowIndex, zipCol, header, zip,
      'Only ' + trimmed.length + ' digits. Probably should be "' + suggestion +
      '". Format the column as Plain text and re-enter it.'));
  } else if (!/^\d{5}$/.test(trimmed)) {
    issues.push(makeIssue_(SEVERITY.ERROR, 'Invalid ZIP', rowIndex, zipCol, header, zip,
      'ZIP must be exactly 5 digits (no ZIP+4, letters, or symbols).'));
  } else if (isNumberWithFewerThan5Digits) {
    issues.push(makeIssue_(SEVERITY.WARNING, 'ZIP leading zero is only formatting', rowIndex, zipCol, header, zip,
      'Displays as 5 digits, but the stored number is ' + rawValue +
      '. Format the column as Plain text and re-enter it so the leading zero is kept.'));
  }
}

/**
 * Checks a field built from the address parts (address_id or address_full)
 * against what the formula should produce. Skipped when any part is missing
 * or is a spreadsheet error, since that is reported elsewhere.
 */
function checkCombinedField_(row, rowIndex, C, usable, issues, spec) {
  const actual = usable(row, rowIndex, spec.targetCol);
  if (actual === null || actual === '') return;

  const parts = {
    line1: usable(row, rowIndex, C.line1),
    city: usable(row, rowIndex, C.city),
    state: usable(row, rowIndex, C.state),
    zip: usable(row, rowIndex, C.zip),
  };
  const anyPartUnavailable = Object.keys(parts).some(function (k) { return parts[k] === null; });
  if (anyPartUnavailable) return;

  const expected = spec.build(parts);
  if (actual !== expected) {
    issues.push(makeIssue_(SEVERITY.ERROR, spec.rule, rowIndex, spec.targetCol, spec.targetName, actual,
      'Expected "' + expected + '" from ' + spec.formulaText + '.'));
  }
}

/**
 * Every precinct-assigned row's ts_code must be different from every other
 * precinct-assigned row's. Other rows are skipped: their ts_code must be
 * blank, which is reported by the per-row checks.
 */
function checkTsCodeUnique_(displayRows, tsCodeCol, usable, rowRules, issues) {
  if (tsCodeCol < 0) return;
  // groupRowIndexesBy_ skips a row when its key is null; no rows are
  // pre-excluded here because blank rows already have no rules (null).
  const rowsByCode = groupRowIndexesBy_(displayRows, new Set(), function (row, rowIndex) {
    if (rowRules[rowIndex] !== ROW_RULES.PRECINCT_ASSIGNED) return null;
    const value = usable(row, rowIndex, tsCodeCol);
    return value ? value : null;
  });

  rowsByCode.forEach(function (rowIndexes, code) {
    if (rowIndexes.length < 2) return;
    rowIndexes.forEach(function (rowIndex) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Duplicate ts_code', rowIndex, tsCodeCol, 'ts_code', code,
        'Same ts_code also in row(s) ' + listOtherSheetRows_(rowIndexes, rowIndex) + '. Each row needs a unique ts_code.'));
    });
  });
}

/**
 * Vote center, dropbox and early vote rows: one row per location for each
 * location_type. The same address_id may appear under different types (a
 * library that is both a dropbox and an early vote site), but not twice under
 * the same type. Precinct-assigned rows are skipped, because several precincts
 * may share one location. Every row in a repeated group is flagged and points
 * to the others.
 */
function checkAddressIdUniquePerLocationType_(displayRows, C, usable, rowRules, issues) {
  if (C.addressId < 0) return;
  // \u0001 never appears in sheet text, so it safely joins the two parts.
  const rowsByTypeAndId = groupRowIndexesBy_(displayRows, new Set(), function (row, rowIndex) {
    if (rowRules[rowIndex] !== ROW_RULES.VOTE_CENTER) return null;
    const addressId = usable(row, rowIndex, C.addressId);
    if (!addressId) return null;
    const locationType = usable(row, rowIndex, C.locationType).trim().toLowerCase();
    return locationType + '\u0001' + addressId;
  });

  rowsByTypeAndId.forEach(function (rowIndexes, key) {
    if (rowIndexes.length < 2) return;
    const parts = key.split('\u0001');
    const locationType = parts[0];
    const addressId = parts[1];
    rowIndexes.forEach(function (rowIndex) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Duplicate address_id', rowIndex, C.addressId, 'address_id', addressId,
        'Same address_id with location_type "' + locationType + '" also in row(s) ' +
        listOtherSheetRows_(rowIndexes, rowIndex) + '. Each location needs only one row per location type.'));
    });
  });
}

/**
 * Vote center, dropbox and early vote rows: polling_latitude and
 * polling_longitude must be numbers
 * (ERROR), within valid ranges (ERROR), and inside the US (WARNING).
 * Blank values are reported by the required-value check.
 */
function checkCoordinates_(row, rowIndex, C, usable, issues) {
  const latText = usable(row, rowIndex, C.latitude);
  const lonText = usable(row, rowIndex, C.longitude);
  // Accepts plain decimal numbers like 40.7128 or -74.006. Rejects text,
  // degree symbols, commas, and "N/W" suffixes.
  const numberPattern = /^-?\d+(\.\d+)?$/;

  let latitude = null;
  let longitude = null;

  if (latText) {
    if (!numberPattern.test(latText.trim())) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Coordinate not a number', rowIndex, C.latitude,
        'polling_latitude', latText, 'Must be a decimal number such as 40.7128.'));
    } else {
      latitude = Number(latText);
      if (latitude < -90 || latitude > 90) {
        // Most US longitudes are beyond ±90, so swapped values usually land
        // here as an out-of-range latitude. Say so when swapping would fix it.
        const swappedWouldWork = lonText && numberPattern.test(lonText.trim()) &&
          isInsideUs_(Number(lonText), latitude);
        issues.push(makeIssue_(SEVERITY.ERROR, 'Coordinate out of range', rowIndex, C.latitude,
          'polling_latitude', latText,
          'Latitude must be between -90 and 90.' +
            (swappedWouldWork ? ' Latitude and longitude look swapped.' : '')));
        latitude = null;
      }
    }
  }

  if (lonText) {
    if (!numberPattern.test(lonText.trim())) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'Coordinate not a number', rowIndex, C.longitude,
        'polling_longitude', lonText, 'Must be a decimal number such as -74.0060.'));
    } else {
      longitude = Number(lonText);
      if (longitude < -180 || longitude > 180) {
        issues.push(makeIssue_(SEVERITY.ERROR, 'Coordinate out of range', rowIndex, C.longitude,
          'polling_longitude', lonText, 'Longitude must be between -180 and 180.'));
        longitude = null;
      }
    }
  }

  // The location check needs both values to be valid numbers.
  if (latitude === null || longitude === null) return;
  if (isInsideUs_(latitude, longitude)) return;

  // Suggest the most likely mistake.
  let hint = 'Point is outside the US. Check the coordinates.';
  if (isInsideUs_(latitude, -longitude)) {
    hint = 'Point is outside the US. Longitude is probably missing its minus sign (should be ' + (-longitude) + ').';
  } else if (isInsideUs_(longitude, latitude)) {
    hint = 'Point is outside the US. Latitude and longitude look swapped.';
  }
  // Highlight both cells, since either one could be the wrong value.
  issues.push(makeIssue_(SEVERITY.WARNING, 'Coordinates outside US', rowIndex, C.latitude,
    'polling_latitude', latText, hint));
  issues.push(makeIssue_(SEVERITY.WARNING, 'Coordinates outside US', rowIndex, C.longitude,
    'polling_longitude', lonText, hint));
}

/** True if the point falls inside any of the US_COORDINATE_BOXES. */
function isInsideUs_(latitude, longitude) {
  return US_COORDINATE_BOXES.some(function (box) {
    return latitude >= box.minLat && latitude <= box.maxLat &&
           longitude >= box.minLon && longitude <= box.maxLon;
  });
}

/**
 * Each address_id must always have the same image_url, and each image_url
 * must belong to only one address_id. (Several rows can share one location,
 * so repeating the same pair across rows is fine.)
 */
function checkAddressIdImageUrlOneToOne_(displayRows, C, usable, blankRowIndexes, issues) {
  if (C.addressId < 0 || C.imageUrl < 0) return;

  const urlsByAddressId = new Map();
  const addressIdsByUrl = new Map();
  displayRows.forEach(function (row, rowIndex) {
    if (blankRowIndexes.has(rowIndex)) return;
    const addressId = usable(row, rowIndex, C.addressId);
    const url = usable(row, rowIndex, C.imageUrl);
    if (!addressId || !url) return;
    addToSetMap_(urlsByAddressId, addressId, url);
    addToSetMap_(addressIdsByUrl, url, addressId);
  });

  displayRows.forEach(function (row, rowIndex) {
    if (blankRowIndexes.has(rowIndex)) return;
    const addressId = usable(row, rowIndex, C.addressId);
    const url = usable(row, rowIndex, C.imageUrl);
    if (!addressId || !url) return;

    const urlCount = urlsByAddressId.get(addressId).size;
    if (urlCount > 1) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'address_id ↔ image_url not 1:1', rowIndex, C.imageUrl, 'image_url', url,
        'address_id "' + addressId + '" has ' + urlCount + ' different image_url values. It should have one.'));
    }
    const idCount = addressIdsByUrl.get(url).size;
    if (idCount > 1) {
      issues.push(makeIssue_(SEVERITY.ERROR, 'address_id ↔ image_url not 1:1', rowIndex, C.addressId, 'address_id', addressId,
        'This image_url is used by ' + idCount + ' different address_id values. It should be used by one.'));
    }
  });
}

/** Rows whose every cell matches an earlier row. The first copy is not flagged. */
function checkExactDuplicateRows_(displayRows, blankRowIndexes, issues) {
  const firstRowByContent = new Map();
  displayRows.forEach(function (row, rowIndex) {
    if (blankRowIndexes.has(rowIndex)) return;
    // \u0001 never appears in sheet text, so it safely separates the cells.
    const key = row.join('\u0001');
    if (firstRowByContent.has(key)) {
      const firstSheetRow = toSheetRow_(firstRowByContent.get(key));
      issues.push(makeIssue_(SEVERITY.ERROR, 'Exact duplicate row', rowIndex, -1, '', '',
        'Row is an exact copy of row ' + firstSheetRow + '. Delete one of them.'));
    } else {
      firstRowByContent.set(key, rowIndex);
    }
  });
}

/**
 * WARNING only: two different line_1 values in the same city and ZIP that
 * are the same street once directions and street types are ignored, e.g.
 * "9898 Colfax Ave" and "9898 E Colfax Ave". These are often the same place
 * entered twice.
 */
function checkNearDuplicateAddresses_(displayRows, C, usable, blankRowIndexes, issues) {
  if (C.line1 < 0 || C.city < 0 || C.zip < 0) return;

  // Group rows by (simplified street, city, zip), remembering each group's
  // distinct original line_1 spellings.
  const groups = new Map();
  displayRows.forEach(function (row, rowIndex) {
    if (blankRowIndexes.has(rowIndex)) return;
    const line1 = usable(row, rowIndex, C.line1);
    const city = usable(row, rowIndex, C.city);
    const zip = usable(row, rowIndex, C.zip);
    if (!line1 || !city || !zip) return;

    const key = simplifyStreet_(line1) + '|' + city.trim().toUpperCase() + '|' + zip.trim();
    if (!groups.has(key)) groups.set(key, { spellings: new Set(), rowIndexes: [] });
    const group = groups.get(key);
    group.spellings.add(line1.trim().replace(/\s+/g, ' ').toUpperCase());
    group.rowIndexes.push(rowIndex);
  });

  groups.forEach(function (group) {
    if (group.spellings.size < 2) return;
    const spellingList = Array.from(group.spellings).join('" vs "');
    group.rowIndexes.forEach(function (rowIndex) {
      issues.push(makeIssue_(SEVERITY.WARNING, 'Possible duplicate address', rowIndex, C.line1,
        'polling_place_address_line_1', displayRows[rowIndex][C.line1],
        'Similar addresses in the same city/ZIP: "' + spellingList + '". Check whether these are the same location.'));
    });
  });
}


// =============================================================================
// SMALL HELPERS (rules)
// =============================================================================

/**
 * Lenient proper case: flags a value only when it is entirely uppercase or
 * entirely lowercase. Words containing digits (like "1st" or "I-95") are
 * ignored. An all-caps value passes only if every word is an allowed
 * abbreviation (see ALLOWED_UPPERCASE_ADDRESS_WORDS).
 */
function isProperCaseLenient_(value) {
  const words = value.split(/\s+/)
    .filter(function (w) { return /[A-Za-z]/.test(w) && !/\d/.test(w); })
    .map(function (w) { return w.replace(/[^A-Za-z]/g, ''); });

  if (words.length === 0) return true;

  const letters = words.join('');
  if (letters === letters.toLowerCase()) return false;
  if (letters === letters.toUpperCase()) {
    return words.every(function (w) { return ALLOWED_UPPERCASE_ADDRESS_WORDS.has(w); });
  }
  return true;
}

/** Describes the whitespace problem in a cell, or returns '' if there is none. */
function describeWhitespaceProblem_(value) {
  if (value === '') return '';
  const problems = [];
  if (/^\s/.test(value)) problems.push('leading space');
  if (/\s$/.test(value)) problems.push('trailing space');
  if (/ {2,}/.test(value)) problems.push('double space');
  if (/\t/.test(value)) problems.push('tab');
  if (/[\r\n]/.test(value)) problems.push('line break');
  if (/ /.test(value)) problems.push('non-breaking space');
  return problems.length ? 'Contains: ' + problems.join(', ') + '.' : '';
}

/** Uppercase, drop punctuation, directions and street types: used for near-duplicate matching. */
function simplifyStreet_(line1) {
  return line1.toUpperCase()
    .replace(/[.,#]/g, ' ')
    .split(/\s+/)
    .filter(function (w) { return w !== '' && !ADDRESS_NOISE_WORDS.has(w); })
    .join(' ');
}

/** If a header matches `name` apart from case or spaces, describes it. */
function describeNearMatchHeader_(headers, name) {
  const target = name.toLowerCase().replace(/\s+/g, '');
  for (let i = 0; i < headers.length; i++) {
    if (headers[i].trim() !== name && headers[i].toLowerCase().replace(/\s+/g, '') === target) {
      return ' Column ' + columnToLetter_(i + 1) + ' is "' + headers[i] + '". Rename it to exactly "' + name + '".';
    }
  }
  return '';
}


// =============================================================================
// SMALL HELPERS (general)
// =============================================================================

/**
 * Creates one issue record.
 * @param {string} severity  SEVERITY.ERROR or SEVERITY.WARNING.
 * @param {string} rule      Short rule name shown in the report.
 * @param {number} rowIndex  0-based data row, or -1 for the header row.
 * @param {number} colIndex  0-based column, or -1 for a whole-row / missing-column issue.
 * @param {string} column    Column name shown in the report.
 * @param {string} value     The offending value, shown in the report.
 * @param {string} message   What is wrong and how to fix it.
 */
function makeIssue_(severity, rule, rowIndex, colIndex, column, value, message) {
  return {
    severity: severity,
    rule: rule,
    sheetRow: rowIndex < 0 ? 1 : toSheetRow_(rowIndex),
    colIndex: colIndex,
    column: column,
    value: value,
    message: message,
  };
}

/** Data row index (0-based, after the header) → spreadsheet row number. */
function toSheetRow_(rowIndex) {
  return rowIndex + 2;
}

/** Map of trimmed header name → 0-based column (first occurrence wins). */
function buildColumnIndex_(headers) {
  const index = new Map();
  headers.forEach(function (header, colIndex) {
    const key = header.trim();
    if (key !== '' && !index.has(key)) index.set(key, colIndex);
  });
  return index;
}

/** Groups data-row indexes by a key; rows whose key is null are skipped. */
function groupRowIndexesBy_(displayRows, blankRowIndexes, keyFunction) {
  const groups = new Map();
  displayRows.forEach(function (row, rowIndex) {
    if (blankRowIndexes.has(rowIndex)) return;
    const key = keyFunction(row, rowIndex);
    if (key === null) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rowIndex);
  });
  return groups;
}

function addToSetMap_(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

/** "5, 9, 12" (other rows in the group, as sheet row numbers), shortened if long. */
function listOtherSheetRows_(rowIndexes, currentRowIndex) {
  const others = rowIndexes
    .filter(function (i) { return i !== currentRowIndex; })
    .map(toSheetRow_);
  const shown = others.slice(0, QC_CONFIG.maxRowsListedInMessage).join(', ');
  return others.length > QC_CONFIG.maxRowsListedInMessage
    ? shown + ', … (' + others.length + ' total)'
    : shown;
}

/** 1 → "A", 27 → "AA". */
function columnToLetter_(columnNumber) {
  let letters = '';
  while (columnNumber > 0) {
    const remainder = (columnNumber - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    columnNumber = Math.floor((columnNumber - 1) / 26);
  }
  return letters;
}


// =============================================================================
// SPREADSHEET OUTPUT: highlights and report
// =============================================================================

function getDataSheetOrAlert_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(QC_CONFIG.dataSheetName);
  if (!sheet) {
    SpreadsheetApp.getUi().alert('No tab named "' + QC_CONFIG.dataSheetName + '" was found.');
  }
  return sheet;
}

/**
 * Removes the previous run's highlights. Only cells whose background is
 * exactly one of the two QC colors are reset; other colors are kept.
 * Reads and writes all backgrounds in one call each, which is fast even on
 * large sheets.
 */
function clearQcHighlights_(dataSheet) {
  const range = dataSheet.getDataRange();
  const qcColors = new Set([QC_CONFIG.errorColor, QC_CONFIG.warningColor]);
  let changed = false;
  const backgrounds = range.getBackgrounds().map(function (row) {
    return row.map(function (color) {
      if (qcColors.has(color.toLowerCase())) {
        changed = true;
        return null; // null resets the cell to no fill.
      }
      return color;
    });
  });
  if (changed) range.setBackgrounds(backgrounds);
}

/**
 * Colors problem cells. A whole-row issue (blank or duplicate row) colors
 * the whole row. Errors win over warnings when a cell has both.
 */
function applyQcHighlights_(dataSheet, issues, columnCount) {
  if (issues.length === 0) return;
  const range = dataSheet.getDataRange();
  const backgrounds = range.getBackgrounds();

  const paint = function (rowOffset, colIndex, severity) {
    if (!backgrounds[rowOffset] || colIndex >= backgrounds[rowOffset].length) return;
    const color = severity === SEVERITY.ERROR ? QC_CONFIG.errorColor : QC_CONFIG.warningColor;
    // Don't let a warning overwrite an error color already painted.
    if (backgrounds[rowOffset][colIndex] === QC_CONFIG.errorColor) return;
    backgrounds[rowOffset][colIndex] = color;
  };

  issues.forEach(function (issue) {
    const rowOffset = issue.sheetRow - 1; // Position inside getDataRange(), which starts at row 1.
    if (issue.colIndex >= 0) {
      paint(rowOffset, issue.colIndex, issue.severity);
    } else if (issue.sheetRow > 1) {
      for (let c = 0; c < columnCount; c++) paint(rowOffset, c, issue.severity);
    }
    // Header-level issues for a missing column have no cell to color.
  });

  range.setBackgrounds(backgrounds);
}

/**
 * Rewrites the QC Report tab: a summary block, counts per rule, and one row
 * per issue with a clickable link to the cell.
 */
function writeQcReport_(dataSheet, locationTypeSummary, issues, rowsChecked) {
  const spreadsheet = dataSheet.getParent();
  let report = spreadsheet.getSheetByName(QC_CONFIG.reportSheetName);
  if (!report) report = spreadsheet.insertSheet(QC_CONFIG.reportSheetName);
  report.clear();
  report.setFrozenRows(0);

  const errorCount = issues.filter(function (i) { return i.severity === SEVERITY.ERROR; }).length;
  const warningCount = issues.length - errorCount;
  const timeZone = spreadsheet.getSpreadsheetTimeZone();
  const runTime = Utilities.formatDate(new Date(), timeZone, 'yyyy-MM-dd HH:mm:ss');

  // ---- Summary block -----------------------------------------------------
  const summary = [
    ['QC Report', ''],
    ['Status', errorCount === 0 ? 'PASS' : 'FAIL'],
    ['Run at', runTime],
    ['Tab checked', QC_CONFIG.dataSheetName],
    ['Rows checked', rowsChecked],
    ['Location types', locationTypeSummary],
    ['Errors', errorCount],
    ['Warnings', warningCount],
  ];
  report.getRange(1, 1, summary.length, 2).setValues(summary);
  report.getRange(1, 1).setFontWeight('bold').setFontSize(14);
  report.getRange(2, 2).setFontWeight('bold')
    .setBackground(errorCount === 0 ? '#b7e1cd' : QC_CONFIG.errorColor);

  // ---- Counts per rule ---------------------------------------------------
  let nextRow = summary.length + 2;
  const countsByRule = new Map();
  issues.forEach(function (issue) {
    const key = issue.severity + '\u0001' + issue.rule;
    countsByRule.set(key, (countsByRule.get(key) || 0) + 1);
  });
  if (countsByRule.size > 0) {
    const ruleRows = [['Severity', 'Rule', 'Count']];
    countsByRule.forEach(function (count, key) {
      const parts = key.split('\u0001');
      ruleRows.push([parts[0], parts[1], count]);
    });
    report.getRange(nextRow, 1, ruleRows.length, 3).setValues(ruleRows);
    report.getRange(nextRow, 1, 1, 3).setFontWeight('bold').setBackground('#eeeeee');
    nextRow += ruleRows.length + 1;
  }

  // ---- Issue list --------------------------------------------------------
  if (issues.length === 0) {
    report.getRange(nextRow, 1).setValue('No issues found. The sheet is ready for upload.');
  } else {
    const sheetId = dataSheet.getSheetId();
    const header = [['Severity', 'Rule', 'Cell', 'Column', 'Value', 'Problem / fix']];
    const rows = issues.map(function (issue) {
      return [
        issue.severity,
        issue.rule,
        makeCellLinkFormula_(sheetId, issue),
        asPlainText_(issue.column),
        asPlainText_(issue.value),
        asPlainText_(issue.message),
      ];
    });
    report.getRange(nextRow, 1, 1, header[0].length).setValues(header)
      .setFontWeight('bold').setBackground('#eeeeee');
    report.getRange(nextRow + 1, 1, rows.length, header[0].length).setValues(rows);

    // Color the severity column so errors stand out.
    const severityColors = issues.map(function (issue) {
      return [issue.severity === SEVERITY.ERROR ? QC_CONFIG.errorColor : QC_CONFIG.warningColor];
    });
    report.getRange(nextRow + 1, 1, rows.length, 1).setBackgrounds(severityColors);
  }

  report.setColumnWidth(1, 90);
  report.setColumnWidth(2, 240);
  report.setColumnWidth(3, 70);
  report.setColumnWidth(4, 220);
  report.setColumnWidth(5, 260);
  report.setColumnWidth(6, 520);
  report.activate();
}

/**
 * A clickable link that jumps to the problem cell on FINAL. Whole-row issues
 * link to column A of the row; missing columns get plain text.
 */
function makeCellLinkFormula_(sheetId, issue) {
  if (issue.colIndex < 0 && issue.sheetRow === 1) return 'Header';
  const columnLetter = columnToLetter_(issue.colIndex >= 0 ? issue.colIndex + 1 : 1);
  const label = issue.colIndex >= 0 ? columnLetter + issue.sheetRow : 'Row ' + issue.sheetRow;
  return '=HYPERLINK("#gid=' + sheetId + '&range=' + columnLetter + issue.sheetRow + '", "' + label + '")';
}

/**
 * Forces a value to be stored as text in the report. Without the leading
 * apostrophe, a value like "=A1" or "#REF!" could be read as a formula.
 */
function asPlainText_(value) {
  const text = String(value);
  return text === '' ? '' : "'" + text;
}
