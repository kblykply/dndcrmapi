const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {runJob}=require('./logo-documents-worker.cjs');
const {identityKey,normalizeDocuments,storagePath}=require('../dist/src/logo-documents/core.js');
(async()=>{
 const identity={customerCode:'TEST-ONLY',unitCode:'TEST-UNIT',currency:'GBP'},bytes=Buffer.from('%PDF-1.4\n% synthetic transfer verification\n%%EOF\n');
 const row={...identity,docId:1,fileId:2,fileName:'verification.pdf',fileSize:bytes.length,relativePath:'2026/11/20261127/12/2.pdf',kind:'invoice',number:'TEST',invoiceOk:'DND',authorizationCode:'',complete:1};
 const document=normalizeDocuments([row])[0],job={kind:'CATALOGUE',caseKey:identityKey(identity),documentId:document.id,payload:{identity}};
 const logo={request:()=>({input(){return this},async query(){return{recordset:[row]}}})};
 let fileReads=0,uploads=0;
 const never=async()=>{throw Error('Catalogue must never read a PDF')};
 assert.equal((await runJob(job,{logo,readFile:never,realpath:never,stat:never})).documents.length,1);
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'crm-kets-fixture-'));
 try{
  const relative=row.relativePath,full=path.join(root,relative);await fs.mkdir(path.dirname(full),{recursive:true});await fs.writeFile(full,bytes);
  const target=storagePath(document),url=`https://storage.example.invalid/storage/v1/object/upload/sign/logo-documents/${target}?token=synthetic`;
  const fetchJob={...job,kind:'FETCH',payload:{identity,document,upload:{url,path:target}}};
  const dependencies={logo,root,origin:'https://storage.example.invalid',readFile:async file=>{fileReads++;return fs.readFile(file)},upload:async(input,options)=>{uploads++;assert.equal(options.method,'PUT');assert.deepEqual(options.body,bytes);return{ok:true}}};
  const result=await runJob(fetchJob,dependencies);assert.equal(fileReads,1);assert.equal(uploads,1);assert.match(result.sha256,/^[a-f0-9]{64}$/);
  await assert.rejects(runJob({...fetchJob,documentId:'f'.repeat(64)},dependencies),/SOURCE_CHANGED/);
  await assert.rejects(runJob({...fetchJob,payload:{...fetchJob.payload,upload:{url:'https://untrusted.example.invalid/exfiltrate',path:target}}},dependencies),/INVALID_UPLOAD_TARGET/);
  assert.equal(fileReads,1,'Unauthorized targets never reach file reads');
  await assert.rejects(runJob({...fetchJob,caseKey:'f'.repeat(64)},dependencies),/INVALID_IDENTITY/);
  await fs.writeFile(full,Buffer.alloc(1));await assert.rejects(runJob(fetchJob,dependencies),/SOURCE_CHANGED/);
  assert.equal(uploads,1);
  console.log(JSON.stringify({metadataOnly:'passed',firstRequestedPdfOnly:'passed',contentHash:'passed',forgedCase:'denied',changedSource:'denied',uploadExfiltration:'denied',realCustomerPdfBytesRead:0,realUploads:0}));
 }finally{await fs.rm(root,{recursive:true,force:true})}
})().catch(error=>{console.error(error.message);process.exitCode=1});
