const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync('vendor/native-weaver/scholarium-weaver-native.js', 'utf8');
const start = src.indexOf('  function strings(value)');
const end = src.indexOf('\n  var RETRIEVAL_FAILURE_STATUSES', start);
assert.ok(start >= 0 && end > start, 'Weaver search compiler and refinement must be bundled');
const box = { asRecord: x => x && typeof x === 'object' && !Array.isArray(x) ? x : {}, asArray: x => Array.isArray(x) ? x : [], str: x => typeof x === 'string' ? x : '', parseObject: JSON.parse };
vm.runInNewContext(src.slice(start, end) + '\nthis.refine = refineUnknownQuery;', box);
function setup(responses, answers) {
 const log = []; let requests = 0;
 const ctx = { scope: () => ({ workspaceRoot: 'vault' }), request: async (_url, options) => { requests++; assert.equal(options.body.workspace, 'vault'); return responses.shift(); }, askAgent: async () => answers.shift() };
 return { ctx, log, count: () => requests };
}
const found = title => ({ ok: true, data: { manifest: { records: title ? [{title}] : [] }, sources: [{source:'openalex',ok:true}] } });
test('selects a candidate only after real probes and a sample review', async () => {
 const x = setup([found('original paper'), found('related expanded paper')], [
  {ok:true,text:JSON.stringify({query:'expanded query',terms:[{term:'original',evidence:'hypothesis'}]})},
  {ok:true,text:JSON.stringify({choice:'v1',scores:{v0:40,v1:70},reason:'sample'})}
 ]);
 assert.equal(await box.refine(x.ctx,'topic','original query', s => x.log.push(s)), 'expanded query');
 assert.equal(x.count(), 2); assert.match(x.log.join(' '), /sample/);
});
test('empty candidate results retain the original query', async () => {
 const x = setup([found('original'),found('')],[{ok:true,text:'{"query":"candidate"}'}]);
 assert.equal(await box.refine(x.ctx,'topic','original', s => x.log.push(s)), 'original');
});
test('exclusions are moved to screening preferences before database probes', async () => {
 const metadata = {};
 const x = setup([found('original'), found('')],[{ok:true,text:'{"query":"candidate NOT other"}'}]);
 assert.equal(await box.refine(x.ctx,'topic','original', () => {}, metadata), 'original');
 assert.equal(x.count(), 2);
 assert.ok(metadata.researchIntent.exclusion_preferences.includes('other'));
 assert.ok(metadata.multiQueries.every(query => !/\bNOT\b/i.test(query)));
});
