import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { DOCUMENT_BUCKET, storagePath } from './core';
@Injectable()
export class LogoDocumentStorageService {
  private async storage() {
    const { supabaseAdmin } = await import('../lib/supabase-admin.js');
    const bucket = await supabaseAdmin.storage.getBucket(DOCUMENT_BUCKET);
    if (bucket.error || bucket.data?.public !== false)
      throw new ServiceUnavailableException('Özel belge deposu hazır değil.');
    return supabaseAdmin.storage.from(DOCUMENT_BUCKET);
  }
  async signedRead(path: string) {
    const store = await this.storage();
    const { data, error } = await store.createSignedUrl(path, 60);
    if (error || !data?.signedUrl)
      throw new ServiceUnavailableException(
        'Belge bağlantısı oluşturulamadı. Tekrar deneyin.',
      );
    return data.signedUrl;
  }
  async signedUpload(id: string) {
    const store = await this.storage(),
      path = storagePath({ id });
    const { data, error } = await store.createSignedUploadUrl(path, {
      upsert: true,
    });
    if (error || !data)
      throw new ServiceUnavailableException('Belge isteği hazırlanamadı.');
    return { url: data.signedUrl, path };
  }
}
