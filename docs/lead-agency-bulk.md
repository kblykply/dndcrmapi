# Ajans (emlakçı) adına toplu lead girişi

29 Kasım 2026.

## İhtiyaç

Çağrı merkezinin, bir emlakçının sunum yaptığı yaklaşık 100 kişiyi CRM'e o emlakçı adına girmesi gerekiyordu. Önceden bu mümkün değildi:

- Lead kaydında ajans alanı yoktu. Yeni lead olarak girilen kişi hiçbir ajansa bağlanamıyordu.
- Ajans bağlantısı yalnız müşteri kaydında vardı. Müşteri oluşturmak ve ajans modülünü görmek `CALLCENTER` rolüne kapalıydı (`ADMIN`, `MANAGER`, `SALES`, `AFTERSALES`).
- Toplu giriş yoktu. 100 kişi tek tek girilmek zorundaydı.

Çağrı merkezine müşteri modülünü açmak kimlik, finans ve daire bilgilerini de açacaktı. Bu yüzden çözüm lead tarafında yapıldı.

## Değişiklikler

- `Lead.agencyId` alanı eklendi, `Agency` modeline bağlı. Ajans silinirse alan boşalır (`ON DELETE SET NULL`). Migration: `20261129120000_lead_agency`.
- `GET /leads/agency-options?q=`: `CALLCENTER`, `MANAGER`, `ADMIN` ve `SALES` için ajans seçim listesi. Yalnız `id`, `name`, `city`, `status` döner. Ajansın iletişim bilgileri, notları ve sorumlusu dönmez.
- `POST /leads`: opsiyonel `agencyId` alır. Bilinmeyen ajans `400 Selected agency not found` döner. Ajans bilgisi audit kaydına yazılır.
- `POST /leads/bulk` (`CALLCENTER`, `ADMIN`): `{ agencyId?, source?, dryRun?, rows: [{ fullName, phone, email?, notes? }] }`. Tek seferde en fazla 500 satır.
  - `dryRun: true` hiçbir şey yazmaz, yalnız kontrol sonucunu döner.
  - Her satır şu durumlardan birini alır: `READY` / `CREATED`, `INVALID` (gerekçesiyle), `DUPLICATE_IN_BATCH` (aynı listede tekrar) veya `EXISTING` (CRM'de arşivlenmemiş bir lead aynı telefonla zaten var; kayıt numarası, durumu ve ajansı döner).
  - Telefonlar rakamların son 10 hanesiyle karşılaştırılır. Böylece `+90 533…`, `0533…` ve `533…` aynı numara sayılır.
  - Gerçek çalıştırma kontrolü yeniden yapar ve yalnız yeni kişileri tek transaction'da oluşturur (`createManyAndReturn`). Her lead için `LEAD_BULK_CREATE` audit kaydı yazılır (`batchId`, ajans, kaynak).
  - Kaynak boş bırakılırsa `Acente: <ajans adı>` yazılır. Çağrı merkezi kullanıcısı `ownerCallCenterId` olur.
  - Toplu eklenen kişilere `newPriorityAt` verilmez. Böylece "Yeni" önceliği almazlar ve web'den gelen taze başvuruların önüne geçmezler.
- `GET /leads`: `agencyId` filtresi alır. Değeri bir ajans kimliği, `any` (ajanstan gelenler) veya `none` (ajanssız) olabilir. Arama ajans adını da kapsar. Sayfada ajanslı lead varsa satırlara `agency: { id, name }` eklenir, bunun için tek bir küçük sorgu çalışır. Ajanslı lead yoksa yanıt eskisiyle aynıdır.
- `GET /leads/:id`: `agency` alanını döner.
- `PATCH /leads/:id/core`: `agencyId` alır. Ajanssız bir lead'i ajansa bağlamak çekirdek alanları düzenleyebilen herkese açıktır. Bağlı ajansı değiştirmek veya kaldırmak yalnız `MANAGER` ve `ADMIN` içindir, çünkü komisyon hakkını etkiler. Önceki ajans audit kaydına yazılır.
- `GET /agencies/:id`: ajansa bağlı arşivlenmemiş lead sayısını ve ilk 200 lead'in adını, durumunu ve tarihini döner. Telefon dönmez. Ajansın sorumlusu olmayan satış kullanıcıları yalnız sayıyı görür.

## Dağıtım

Migration otomatik çalışmaz. API'nin yeni sürümü ayağa kalkmadan **önce** veritabanında çalıştırılmalıdır:

```bash
npx prisma migrate status
npx prisma migrate deploy
```

`migrate deploy` bekleyen tüm migration'ları uygular. Çalıştırmadan önce `migrate status` listesine bakın. Değişiklik yalnız boş bırakılabilir (nullable) bir kolon, bir index ve bir foreign key ekler. Bu yüzden eski API sürümü migration'dan sonra da sorunsuz çalışır. Sıra şöyle olmalı: migration, sonra API, sonra web.

## Doğrulama

- `src/leads/leads.agency.spec.ts`: telefon anahtarı, satır kontrolleri, tek lead ajans bağlantısı, bilinmeyen ajans, seçim listesinin dar alanları, liste filtresi, ajans değiştirme yetkisi, toplu kontrol ve ekleme, rol ve 500 satır sınırı.
- API'de tüm Jest testleri ve `nest build` geçti.
- Web: `tests/lead-bulk-parse.test.mjs` ve `tests/leads-agency-bulk.browser.cjs` (API tamamen taklit edilir, gerçek kayıt oluşturulmaz).
