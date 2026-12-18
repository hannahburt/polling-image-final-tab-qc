// Mixed-sheet test: precinct-assigned rows next to vote center, dropbox and
// early vote rows on one FINAL tab, plus the column rules that depend on
// which kinds of rows a sheet has. Prints every issue found, like the other
// tests; the comment on each case says what should (or should not) appear.
const fs = require('fs'); const vm = require('vm');
const ctx = {}; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(require('path').join(__dirname, '..', 'QC_Check.gs'), 'utf8') +
  '\nthis.check = (h,d,r) => checkLocations_(h,d,r);', ctx);

const H = ['address_id','polling_place_county','polling_place_precinct_name','ts_code','ts_match','polling_place_name','polling_place_address_full','polling_place_address_line_1','polling_place_address_city','polling_place_address_state','polling_place_address_zip','polling_latitude','polling_longitude','image_url','location_type'];

// Builds one row. Each distinct line1 gets its own image, so the
// address_id ↔ image_url rule stays quiet unless a case wants it.
function row(o) {
  const b = {county:'DENVER', pname:'', ts:'', match:'', name:'CITY HALL', line1:'100 Main St', city:'Denver', state:'CO', zip:'80202', lat:'', lon:'', type:'precinct-assigned', ...o};
  const url = 'gs://bucket/' + b.line1.replace(/\W/g, '') + '.jpg';
  const id = (b.line1+'_'+b.city+'_'+b.state+'_'+b.zip).toUpperCase();
  return [id,b.county,b.pname,b.ts,b.match,b.name,b.line1+', '+b.city+', '+b.state+' '+b.zip,b.line1,b.city,b.state,b.zip,b.lat,b.lon,url,b.type];
}
function run(title, headers, rows) {
  console.log('\n=== ' + title);
  const issues = ctx.check(headers, rows, rows.map(r => r.slice()));
  issues.sort((a,b) => a.sheetRow - b.sheetRow);
  if (issues.length === 0) console.log('(no issues)');
  for (const i of issues) console.log(i.sheetRow, i.severity.padEnd(7), i.rule.padEnd(36), i.column, '|', i.message);
}

const precinct = (n, o) => row({pname:'Precinct ' + n, ts:'CO_DENVER_' + n, match:'match', ...o});
const site = (type, o) => row({name:'LIBRARY', line1:'200 Oak St', lat:'39.74', lon:'-104.99', type, ...o});

run('Mixed sheet', H, [
  precinct(1),                                   // 2  clean precinct row, no coordinates needed
  precinct(2),                                   // 3  clean: precincts may share a location
  site('dropbox'),                               // 4  clean
  site('early vote'),                            // 5  clean: same address as row 4, different type
  site('dropbox'),                               // 6  ERROR duplicate address_id with row 4 (same type)
  site('vote center', {line1:'300 Elm St', ts:'CO_DENVER_9'}), // 7 ERROR ts_code filled on a vote center row
  site('vote center', {line1:'400 Pine St', lat:''}),          // 8 ERROR latitude blank on a vote center row
  precinct(1, {line1:'500 Ash St'}),             // 9  ERROR duplicate ts_code with row 2
  precinct(10, {ts:'', match:''}),               // 10 ERROR ts_code and ts_match blank
  site('Dropbox', {line1:'600 Fir St', lat:'abc'}), // 11 ERROR location_type case; still checked as a dropbox (bad latitude)
  row({type:'library', line1:'700 Oak St'}),     // 12 ERROR invalid type; shared checks only (no ts/precinct/coordinate errors)
]);

run('Precinct-only sheet without coordinate columns: should pass',
  H.filter(h => h !== 'polling_latitude' && h !== 'polling_longitude'),
  [precinct(1), precinct(2)].map(r => r.filter((_, i) => i !== 11 && i !== 12)));

run('Vote center-only sheet that still has precinct columns: one column error each, no per-row errors',
  H, [site('vote center'), site('early vote')]);

run('Mixed sheet missing ts_code and coordinate columns: column errors explain why',
  H.filter(h => !['ts_code','polling_latitude','polling_longitude'].includes(h)),
  [precinct(1), site('dropbox')].map(r => r.filter((_, i) => ![3, 11, 12].includes(i))));

run('No location_type column: one error, no other checks',
  H.slice(0, -1), [precinct(1).slice(0, -1)]);
