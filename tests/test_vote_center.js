// Vote Center test: shared rules plus the vote-center-specific ones.
const fs = require('fs'); const vm = require('vm');
const ctx = {}; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(require('path').join(__dirname, '..', 'QC_Check.gs'),'utf8') +
  '\nthis.check = (h,d,r) => checkLocations_(h,d,r);', ctx);
const H = ['address_id','polling_place_county','polling_place_municipal','polling_place_name','polling_place_address_full','polling_place_address_line_1','polling_place_address_city','polling_place_address_state','polling_place_address_zip','polling_latitude','polling_longitude','image_url','location_type','ts_code'];
let n = 0;
function row(o) {
  n++;
  const b = {county:'DENVER', muni:'', name:'LIBRARY '+n, line1:(100+n)+' Main St', city:'Denver', state:'CO', zip:'80202', lat:'39.74', lon:'-104.99', url:'gs://bucket/'+n+'.jpg', type:'vote center', ts:'', ...o};
  const id = (b.line1+'_'+b.city+'_'+b.state+'_'+b.zip).toUpperCase();
  return [id,b.county,b.muni,b.name,b.line1+', '+b.city+', '+b.state+' '+b.zip,b.line1,b.city,b.state,b.zip,b.lat,b.lon,b.url,b.type,b.ts];
}
const rows = [
  row({}),                                    // 2 clean
  row({line1:'101 Main St', url:'gs://bucket/1.jpg'}), // 3 dup address_id with row 2 (not an exact dup: name differs)
  row({lat:'', lon:'abc'}),                   // 4 blank lat, non-number lon
  row({lat:'95'}),                            // 5 out of range
  row({lon:'104.99'}),                        // 6 missing minus sign
  row({lat:'-104.99', lon:'39.74'}),          // 7 swapped
  row({lat:'61.2', lon:'-149.9', state:'AK'}),// 8 Anchorage OK
  row({lat:'52.9', lon:'173.2', state:'AK'}), // 9 Aleutians OK
  row({lat:'13.47', lon:'144.75', state:'GU'}),// 10 Guam OK
  row({type:'early vote'}),                   // 11 allowed type OK
  row({type:'Vote Center'}),                  // 12 location_type capitalization
  row({type:'library'}),                      // 13 location_type not allowed
  row({type:''}),                             // 14 location_type blank
];
const issues = ctx.check(H, rows, rows.map(r=>r.slice()));
issues.sort((a,b)=>a.sheetRow-b.sheetRow);
for (const i of issues) console.log(i.sheetRow, i.severity.padEnd(7), i.rule.padEnd(28), i.column, '|', i.message);
