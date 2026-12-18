// Loads the Apps Script file into Node and runs the pure check function on sample rows.
const fs = require('fs'); const vm = require('vm');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'QC_Check.gs'), 'utf8');
const ctx = {}; vm.createContext(ctx);
vm.runInContext(src + '\nthis.check = (h,d,r) => checkLocations_(h,d,r);', ctx);

const H = ['address_id','polling_place_county','polling_place_precinct_name','polling_place_precinct_number','polling_place_precinct_ward','polling_place_municipal','ts_code','ts_match','polling_place_name','polling_place_address_full','polling_place_address_line_1','polling_place_address_city','polling_place_address_state','polling_place_address_zip','image_url','location_type'];
function row(o) {
  const b = {county:'FRANKLIN', pname:'Precinct 1', pnum:'', ward:'', muni:'', ts:'OH_FRANKLIN_0001', match:'MATCH', name:'CITY HALL', line1:'100 Main St', city:'Columbus', state:'OH', zip:'43215', url:'https://storage.googleapis.com/bucket/a.jpg', type:'precinct-assigned', ...o};
  const id = o.id !== undefined ? o.id : (b.line1+'_'+b.city+'_'+b.state+'_'+b.zip).toUpperCase();
  const full = o.full !== undefined ? o.full : b.line1+', '+b.city+', '+b.state+' '+b.zip;
  return [id,b.county,b.pname,b.pnum,b.ward,b.muni,b.ts,b.match,b.name,full,b.line1,b.city,b.state,b.zip,b.url,b.type];
}
const rows = [
  row({}),                                                     // 2 clean
  row({ts:'OH_FRANKLIN_0002', pnum:'5'}),                      // 3 clean (same location, different precinct)
  row({ts:'#REF!'}),                                           // 4 spreadsheet error
  row({ts:'OH_FRANKLIN_0004', pname:'', pnum:'ALL'}),          // 5 placeholder
  row({ts:'OH_DELAWARE_0005'}),                                // 6 other ts_code prefix: allowed, format not checked
  row({ts:'OH_FRANKLIN_0006', county:'Franklin'}),             // 7 county case
  row({ts:'OH_FRANKLIN_0007', name:'City Hall'}),              // 8 name case
  row({ts:'OH_FRANKLIN_0008', line1:'200 OAK ST', url:'https://storage.googleapis.com/bucket/b.jpg'}), // 9 line1 all caps
  row({ts:'OH_FRANKLIN_0009', line1:'300 US Hwy 1', url:'https://storage.googleapis.com/bucket/c.jpg'}),// 10 ok
  row({ts:'OH_FRANKLIN_0010', zip:'2134', state:'MA', url:'gs://bucket/d.jpg'}), // 11 lost zero
  row({ts:'OH_FRANKLIN_0011', url:'NO COVERAGE'}),             // 12 bad url
  row({ts:'OH_FRANKLIN_0012', match:'no match'}),              // 13 ts_match
  row({ts:'OH_FRANKLIN_0013', name:'CITY  HALL '}),            // 14 whitespace
  row({ts:'OH_FRANKLIN_0001'}),                                // 15 duplicate ts_code with row 2 AND exact dup of row 2
  row({ts:'OH_FRANKLIN_0015', id:'WRONG_ID'}),                 // 16 address_id wrong
  row({ts:'OH_FRANKLIN_0016', line1:'9898 E Colfax Ave', url:'https://storage.googleapis.com/bucket/e.jpg'}), // 17
  row({ts:'OH_FRANKLIN_0017', line1:'9898 Colfax Ave', url:'https://storage.googleapis.com/bucket/f.jpg'}),   // 18 near dup
  H.map(()=>''),                                               // 19 blank row
  row({ts:'OH_FRANKLIN_0019', pname:''}),                      // 20 precinct missing
  row({ts:'OH_FRANKLIN_0020', url:'https://storage.googleapis.com/bucket/b.jpg'}), // 21 url shared with row 9's id
  row({ts:'OH_FRANKLIN_0022', type:'precinct assigned'}),      // 22 location_type missing its hyphen: shared checks only
];
const raw = rows.map(r => r.slice());
raw[0][13] = 43215; // 5-digit zip stored as number: allowed, should not be flagged
const issues = ctx.check(H, rows, raw);
issues.sort((a,b)=>a.sheetRow-b.sheetRow);
for (const i of issues) console.log(i.sheetRow, i.severity.padEnd(7), i.rule.padEnd(34), i.column, '|', i.message);
