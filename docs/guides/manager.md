# Yönetici paneli kılavuzu (P11c)

Ekibi izlemek, işi yeniden dağıtmak ve ayrılan bir çalışanın işini devretmek için kullanılır. Ayrıntılı kurallar `docs/p11-plan.md` §15–23'tedir.

## Kim ne görür
| Ekran | Admin | Yönetici | Satış / çağrı temsilcisi | Analist |
|---|---|---|---|---|
| Panel (`/manager`, Ekip sekmesi) | Herkes | Ekibi | — (menüde yok) | Herkes (okuma) |
| Aktivite sekmesi | Herkes | Ekibi | — | — |
| Yeniden atama ve devir | Herkes | Ekibi, ekibine | — (talep eder) | — |
| Üyeliği askıya alma | ✓ | — | — | — |
| Wallboard kuyrukları | Hepsi | Ekiplerinin kuyrukları | Kendi ekibinin kuyruğu (çağrı temsilcisi) | Hepsi |
| Liderlik tablosu | Ayar açıksa | Ayar açıksa | Ayar açıksa | Ayar açıksa |

Paneldeki rakamlar raporlarla aynı kurallarla hesaplanır: kaydın okuma kapsamı, `reports.view` kapsamı ve alan gizliliği. Tutar alanı gizli olan kişi tutar yerine "tutar gizli" görür.

## Panel
- **Dönem:** bugün, son 7 gün ya da bu ay. Açık ve geciken görevler, açık fırsatlar ve durgun fırsatlar dönemden bağımsızdır, o anki durumdur.
- **Uyarılar:** geciken görev, durgun fırsat (`sales_b2b.activity_rules`), riskteki hedef.
- **Onaylar:** üstte, kararınızı bekleyen onay sayısı.

## Yeniden atama
1. "Kimin kayıtları" alanında kişiyi seçin. Türe göre açık ve kapalı kayıt sayıları görünür. Kapsamınız dışındaki kayıtlar yalnızca sayılır.
2. Türleri ve alıcıyı seçin. Varsayılan olarak yalnızca açık kayıtlar taşınır.
3. Bir türde tek seferde en çok 5 000 kayıt taşınır. Fazlası için önce açık kayıtları taşıyın.

Taşınan her kayıt zaman çizelgesinde "atadı" olarak görünür. Alıcı bildirim alır. İşlem denetim kaydına `records.reassigned_bulk` olarak yazılır.

## Ayrılan kullanıcı devri
1. **Kişi:** devredilecek kayıtların özeti görünür.
2. **Alıcılar:** varsayılan alıcı ve isterseniz türe göre başka bir alıcı seçin.
3. **Seçenekler:** ekip ve kuyruk üyeliklerinden çıkarma; üyeliği askıya alma (yalnızca Admin). Askıya alınan kişinin oturumları hemen biter.
4. **Sonuç:** taşınan kayıtlar, paylaşılan görünüm ve raporlar, kişinin bekleyen onay talepleri.

Paylaşılan görünüm ve raporlar varsayılan alıcıya geçer; kişisel olanlar kişide kalır. Devirden sonra KVKK silmesi (`Kullanıcılar → Sil`) yalnızca kişisel veriyi anonimleştirir, çünkü aktarılacak kayıt kalmamıştır.

## Wallboard kuyrukları
- **Bekleyen:** şu an kuyrukta çalan ve cevaplanmamış çağrılar.
- **Bugün:** gelen, cevaplanan, terk (cevaplanmadan biten gelen çağrı), hizmet seviyesi ve ortalama cevaplama süresi.
- Hizmet seviyesi ve terk oranı, bugün biten gelen çağrılara göre hesaplanır; çağrı raporlarındaki tanımla aynıdır.
- Santral bağlantısı koptuğunda kaybolan çağrılar, mutabakat işi CDR'dan tamamladığında sayılara girer.
- Eşikler **Ayarlar → Telefoni → Çağrı ölçü eşikleri** bölümündedir. Wallboard ve raporlar aynı değeri kullanır.

## Liderlik tablosu
- **Ayar:** **Hedefler** sayfasının altındaki "Liderlik tablosu ayarı" (Admin). Varsayılan olarak kapalıdır.
- **Kimler sıralanır:** kişinin ekibi ya da bütün çalışma alanı.
- **Ölçüler:** kazanılan tutar, kazanılan fırsat, sipariş cirosu, cevaplanan çağrı, kapanan görev.
- Açıkken her üye, göremediği kayıtların toplamını da içeren sıralamayı görür. Kayıtların kendisi hiçbir zaman gösterilmez (B154).
