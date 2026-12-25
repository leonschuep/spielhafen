const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');const {strToU8,strFromU8,zipSync,unzipSync}=require('fflate');const {taxReport}=require('../server/tax-report.cjs');
const source=fs.readFileSync(require('node:path').join(__dirname,'../intern/tax-export.js'),'utf8').replace("import {strToU8} from 'fflate';",'').replace(/export function /g,'function ');
const {taxFiles,taxHtml}=vm.runInNewContext(source+';({taxFiles,taxHtml})',{strToU8,Intl});
test('Jahresexport enthält lesbare Tabellen und schützt CSV/HTML vor Formeln und eingebettetem Code',()=>{
 const s={games:[],accounts:[],locations:[],contacts:[],categories:[{id:'c',name:'Software',capitalized:false}],batches:[],sales:[],payments:[],expense_payments:[],movements:[],transfers:[],documents:[],expenses:[{id:'e',category_id:'c',amount_cents:100,incurred_on:'2026-01-01',description:'=HYPERLINK("https://example.invalid") <script>alert(1)</script>'}]};
 const r=taxReport(s,2026,'2026-12-31');const files=taxFiles(r),csv=strFromU8(files['Ausgaben.csv']),html=taxHtml(r);
 assert.match(csv,/'=HYPERLINK/);assert.ok(!html.includes('<script>'));assert.match(html,/&lt;script&gt;/);
 const reopened=unzipSync(zipSync(files));assert.ok(reopened['Jahresuebersicht.html']);assert.ok(reopened['Jahresdaten.json']);assert.ok(reopened['Lagerbestand.csv']);
});
