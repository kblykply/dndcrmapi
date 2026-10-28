// Read-only equivalent of the verified L_223_FATURA_VADE invoice attributes,
// without its customer-parent-group restriction. Payment amounts still come
// exclusively from L_223_ODEME_PLANI. Preserve the original three UNION ALL
// branches, receipt/return joins, exact text variants and bounded raw row count.
// Do not reconstruct or modify the Logo view at runtime.
const aliases = [
  'CARIKODU', 'DAIRE', 'DVZ', 'YETKIKODU', 'FATURAOK',
  'SATISTEMSILCISIKODU', 'EMLAKCIKODU', 'FATURATARIHI',
];
const fields = aliases.map((name) => `[${name}]`).join(', ');
const binaryGroups = aliases.filter((name) => name !== 'FATURATARIHI')
  .map((name) => `CONVERT(varbinary(max), [${name}])`).join(', ');

export const IMPORT_INVOICE_ATTRIBUTES_QUERY = `WITH InvoiceAttributes AS (
  SELECT CK.CODE AS CARIKODU, STK.CODE AS DAIRE,
    CASE WHEN PT.TRCURR = 0 THEN 'TL' WHEN PT.TRCURR = 1 THEN 'USD'
      WHEN PT.TRCURR = 17 THEN 'GBP' WHEN PT.TRCURR = 20 THEN 'EUR' ELSE 'TANIMSIZ' END AS DVZ,
    FT.CYPHCODE AS YETKIKODU, FT.SPECODE AS FATURAOK,
    SM.CODE AS SATISTEMSILCISIKODU, FT.TRADINGGRP AS EMLAKCIKODU,
    PT.PROCDATE AS FATURATARIHI, PRJ.CODE AS projectCode,
    PT.CROSSREF AS crossRef, PT.PAID AS paid
  FROM [LOGO_DND].[dbo].[LG_223_01_INVOICE] AS FT
  INNER JOIN [LOGO_DND].[dbo].[LG_223_01_STLINE] AS STL ON STL.INVOICEREF = FT.LOGICALREF
  INNER JOIN [LOGO_DND].[dbo].[LG_223_ITEMS] AS STK ON STK.LOGICALREF = STL.STOCKREF
  INNER JOIN [LOGO_DND].[dbo].[LG_223_01_PAYTRANS] AS PT ON PT.FICHEREF = FT.LOGICALREF
  INNER JOIN [LOGO_DND].[dbo].[LG_223_CLCARD] AS CK ON FT.CLIENTREF = CK.LOGICALREF
  INNER JOIN [LOGO_DND].[dbo].[L_223_PROJE_KODU_KONTROL] AS PC
    ON PT.TRCODE = PC.TRCODE AND PT.MODULENR = PC.MDL AND PT.FICHEREF = PC.LOGICALREF
  LEFT JOIN [LOGO_DND].[dbo].[LG_223_PROJECT] AS PRJ ON FT.PROJECTREF = PRJ.LOGICALREF
  LEFT JOIN [LOGO_DND].[dbo].[LG_223_01_STLINE] AS RETURNLINE ON STL.LOGICALREF = RETURNLINE.SOURCELINK
  LEFT JOIN [LOGO_DND].[dbo].[LG_SLSMAN] AS SM ON FT.SALESMANREF = SM.LOGICALREF
  LEFT JOIN [LOGO_DND].[dbo].[L_223_5A_PT_ALACAK] AS RECEIPT ON PT.LOGICALREF = RECEIPT.CROSSREF
  WHERE PT.MODULENR = 4 AND PT.TRCODE IN (7,8) AND PT.CANCELLED = 0 AND STL.LINETYPE = 0
), EligibleAttributes AS (
  SELECT ${fields} FROM InvoiceAttributes WHERE projectCode <> 'KDV'
  UNION ALL
  SELECT ${fields} FROM InvoiceAttributes WHERE projectCode = 'KDV'
    AND crossRef IN (SELECT LOGICALREF FROM [LOGO_DND].[dbo].[LG_223_01_PAYTRANS] WHERE MODULENR <> 4)
  UNION ALL
  SELECT ${fields} FROM InvoiceAttributes WHERE projectCode = 'KDV' AND paid = 0
), raw AS (
  SELECT TOP (25001) ${fields} FROM EligibleAttributes
)
SELECT ${fields}, CONVERT(int, COUNT_BIG(*)) AS RAW_COUNT FROM raw
GROUP BY ${fields}, ${binaryGroups}`;
