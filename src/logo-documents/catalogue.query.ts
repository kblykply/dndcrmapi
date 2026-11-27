// All identifiers are fixed. Three exact identity parameters select metadata only;
// the full related case set is returned so a shared PDF cannot leak another case.
export const DOCUMENT_CATALOGUE_QUERY = `WITH Invoices AS (
 SELECT DISTINCT FT.LOGICALREF invoiceRef,FT.GUID invoiceGuid,FT.FICHENO invoiceNo,
 CONVERT(varchar(10),FT.DATE_,23) invoiceDate,PT.LOGICALREF paymentRef,PT.CROSSREF,
 CK.CODE customerCode,STK.CODE unitCode,
 CASE PT.TRCURR WHEN 0 THEN 'TL' WHEN 1 THEN 'USD' WHEN 17 THEN 'GBP' WHEN 20 THEN 'EUR' ELSE 'UNKNOWN' END currency,
 FT.SPECODE invoiceOk,FT.CYPHCODE authorizationCode
 FROM [LOGO_DND].dbo.LG_223_01_INVOICE FT
 JOIN [LOGO_DND].dbo.LG_223_01_STLINE STL ON STL.INVOICEREF=FT.LOGICALREF
 JOIN [LOGO_DND].dbo.LG_223_ITEMS STK ON STK.LOGICALREF=STL.STOCKREF
 JOIN [LOGO_DND].dbo.LG_223_01_PAYTRANS PT ON PT.FICHEREF=FT.LOGICALREF AND PT.MODULENR=4
 JOIN [LOGO_DND].dbo.LG_223_CLCARD CK ON CK.LOGICALREF=FT.CLIENTREF
 WHERE CK.CODE=@customerCode AND FT.CANCELLED=0 AND PT.CANCELLED=0 AND PT.TRCODE IN (7,8) AND STL.LINETYPE=0
), ReceiptLinks AS (
 SELECT DISTINCT I.*,RP.MODULENR receiptModule,RP.FICHEREF receiptRef
 FROM Invoices I JOIN [LOGO_DND].dbo.LG_223_01_PAYTRANS RP
 ON RP.CROSSREF=I.paymentRef
 WHERE RP.CANCELLED=0 AND RP.SIGN=1 AND RP.MODULENR IN (7,10)
 UNION
 SELECT DISTINCT I.*,RP.MODULENR receiptModule,RP.FICHEREF receiptRef
 FROM Invoices I JOIN [LOGO_DND].dbo.LG_223_01_PAYTRANS RP ON I.CROSSREF=RP.LOGICALREF
 WHERE RP.CANCELLED=0 AND RP.SIGN=1 AND RP.MODULENR IN (7,10)
), Links AS (
 SELECT I.*,7 recordType,I.invoiceGuid documentGuid,N'invoice' kind,I.invoiceNo number,I.invoiceDate date,1 complete FROM Invoices I
 UNION ALL
 SELECT R.invoiceRef,R.invoiceGuid,R.invoiceNo,R.invoiceDate,R.paymentRef,R.CROSSREF,R.customerCode,R.unitCode,R.currency,R.invoiceOk,R.authorizationCode,
 12,K.GUID,N'cash_receipt',K.FICHENO,CONVERT(varchar(10),K.DATE_,23),1
 FROM ReceiptLinks R JOIN [LOGO_DND].dbo.LG_223_01_KSLINES K ON K.LOGICALREF=R.receiptRef
 WHERE R.receiptModule=10 AND K.CANCELLED=0 AND K.TRCODE=11
 UNION ALL
 SELECT R.invoiceRef,R.invoiceGuid,R.invoiceNo,R.invoiceDate,R.paymentRef,R.CROSSREF,R.customerCode,R.unitCode,R.currency,R.invoiceOk,R.authorizationCode,
 11,H.GUID,N'bank_receipt',H.FICHENO,CONVERT(varchar(10),H.DATE_,23),
 CASE WHEN EXISTS (
 SELECT 1 FROM [LOGO_DND].dbo.LG_223_01_BNFLINE B2 WHERE B2.SOURCEFREF=H.LOGICALREF AND B2.CANCELLED=0 AND B2.CLIENTREF>0
 AND NOT EXISTS (SELECT 1 FROM ReceiptLinks R2 WHERE R2.receiptModule=7 AND R2.receiptRef=B2.LOGICALREF)
 ) THEN 0 ELSE 1 END
 FROM ReceiptLinks R JOIN [LOGO_DND].dbo.LG_223_01_BNFLINE B ON B.LOGICALREF=R.receiptRef
 JOIN [LOGO_DND].dbo.LG_223_01_BNFICHE H ON H.LOGICALREF=B.SOURCEFREF
 WHERE R.receiptModule=7 AND B.CANCELLED=0 AND B.TRCODE=3 AND H.CANCELLED=0
), Relevant AS (
 SELECT DISTINCT recordType,documentGuid FROM Links WHERE customerCode=@customerCode AND unitCode=@unitCode AND currency=@currency
), Kets AS (
 SELECT D.docId,F.fileId,F.name fileName,F.fileSize,F.relativePath,T.value recordType,G.value logoGuid
 FROM [KetsDocPlace].dbo.dpo_Doc D
 JOIN [KetsDocPlace].dbo.dpc_SchIns SI ON SI.objId=D.docId AND SI.objClassId=D.objClassId
 JOIN [KetsDocPlace].dbo.dpsc_Int32 FM ON FM.schInstanceId=SI.schInstanceId AND FM.fieldId=1 AND FM.value=223
 JOIN [KetsDocPlace].dbo.dpsc_Int32 PD ON PD.schInstanceId=SI.schInstanceId AND PD.fieldId=2 AND PD.value=1
 JOIN [KetsDocPlace].dbo.dpsc_Int32 T ON T.schInstanceId=SI.schInstanceId AND T.fieldId=3 AND T.value IN (7,11,12)
 JOIN [KetsDocPlace].dbo.dpsc_String G ON G.schInstanceId=SI.schInstanceId AND G.fieldId=4
 JOIN [KetsDocPlace].dbo.dpc_Att A ON A.objId=D.docId AND A.objClassId=D.objClassId
 JOIN [KetsDocPlace].dbo.dpo_File F ON F.fileId=A.fileId
 WHERE LOWER(F.name) LIKE '%.pdf'
)
SELECT DISTINCT TOP (10001) K.*,L.kind,L.number,L.date,L.customerCode,L.unitCode,L.currency,L.invoiceOk,L.authorizationCode,L.complete
FROM Kets K JOIN Relevant R ON R.recordType=K.recordType AND R.documentGuid=K.logoGuid COLLATE DATABASE_DEFAULT
JOIN Links L ON L.recordType=K.recordType AND L.documentGuid=K.logoGuid COLLATE DATABASE_DEFAULT`;
