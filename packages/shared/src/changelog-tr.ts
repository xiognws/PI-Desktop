import type { ChangelogEntry } from "./changelog.js";

export const trEntries: ChangelogEntry[] = [
  {
    version: "0.22.10",
    date: "2026-12-04",
    highlights: [
      "Alt ajanlara dağılan bir tur artık pencereyi dondurmuyor. Araç çalıştırmaları ile masaüstünün gereksinim duyduğu okumalar — oturum açma, mesaj ekleme, ayar değiştirme — 32 isteklik tek bir bütçeyi paylaşıyordu; yoğun bir araç yolu bunların hepsini reddedebiliyor ve mesajlar veritabanına ulaşmıyordu. Artık ayrı bütçeleri var.",
    ],
  },
  {
    version: "0.22.9",
    date: "2026-12-04",
    highlights: [
      "Akıllı mod yine her turu denetliyor: güçlü yarı turu açar, işin büyüklüğüne karar verir, işi `Task` ile paketler hâlinde işçiye verir ve her raporu bir sonraki paketten önce denetler. Turu tümüyle ucuz yarıya vermek varsayılandı — plan ve denetim olmadan; artık isteğe bağlı.",
    ],
  },
  {
    version: "0.22.8",
    date: "2026-12-04",
    highlights: [
      "Tamamlanan her yanıt artık akıllı çiftin hangi yarısının (ana/alt) yanıtladığını kısa bir etiketle gösteriyor; tur bitince, sohbeti yeniden açmadan görünür. Devir satırı delegesinin modelini gösterir.",
    ],
  },
  {
    version: "0.22.7",
    date: "2026-12-04",
    highlights: [
      "Akıllı modun güçlü yarısı artık işi kendisi yapmak yerine devrediyor: çiftin işçi modeli, alt ajan listenizde olmasa bile devir hedefi olarak kaydediliyor; böylece düzenleyici tur mekanik adımları ucuz yarıya devredip raporu okuyor. Her yanıt ayrıca onu gerçekten üreten modeli gösteriyor.",
    ],
  },
  {
    version: "0.22.6",
    date: "2026-12-03",
    highlights: [
      "Her oturum durumu artık başlığın önünde görünüyor: plan onayınızı bekleyen bir çalışma, sıradaki turun arkasında bekleyen istemler ve kesilen bir tur kendi işaretini alıyor. Elle durdurulan tur artık hata gibi görünmüyor ve başka pencerede biten tur burada dönmeye devam etmiyor.",
    ],
  },
  {
    version: "0.22.5",
    date: "2026-12-03",
    highlights: [
      "Giriş kutusunun altındaki git değişiklik sayıları artık tek bir konuşmaya değil projeye ait: aynı çalışma kopyasındaki tüm oturumlar tek bir sayı paylaşır ve oturum değiştirince git yeniden okunurken satır boşalmak yerine son bilinen değerler hemen görünür.",
    ],
  },
  {
    version: "0.22.4",
    date: "2026-12-03",
    highlights: [
      "Akıllı mod artık konuşmaya donmuş bir kopyayı değil, Ayarlar'da seçilen model çiftini kullanıyor: eski bir ana veya alt model gösteren oturum, sonraki turda yapılandırılmış çifti benimser ve korur.",
    ],
  },
  {
    version: "0.22.3",
    date: "2026-12-03",
    highlights: [
      "WorkBuddy artık açılışta taşıma hatası vermiyor: ağ geçidi yerel bağlantı noktasını koruyor, yavaş gelen model listesi süreç yeniden başlatılmadan tekrar okunuyor ve bir tur ağ geçidine bağlanmadan önce onu bekliyor.",
    ],
  },
  {
    version: "0.22.2",
    date: "2026-12-02",
    highlights: [
      "Bir turdaki değişiklikler artık dosya başına tek satır olarak görünüyor ve açıldığında yerinde numaralı bir diff'e dönüşüyor; değişmeyen aralıklar katlanıp sayılıyor, ayrı bir süreç paneli yok.",
    ],
  },
  {
    version: "0.22.0",
    date: "2026-11-30",
    highlights: [
      "Bir sohbeti çift modelle akıtın (akıllı mod): basit turlar ucuz modelde başlar, iş yoğunlaşınca güçlü model denetler ve yönlendirir.",
      "Hafıza artık eskimiş bir girişi yeniyle değiştirir; aynı olgunun iki sürümü yan yana yaşamaz.",
      "Kod değişiklikleri bir bakışta okunur: dosya görüntüleyici yaygın dillerde sözdizimi ile renklendirir, diff’leri diff olarak çizer, markdown’ı hazırlanmış açar.",
      "Kullanım görünür: her istek zamanlanır, devredilen iş oturum toplamına eklenir, tedarikçi ve model başına harcama panelde özetlenir.",
      "Uzun oturumlar sağlıklı kalır: sıkıştırma model penceresine göre boyutlanır, yarım kalan yanıtlar yeniden denenir, oturum sıkıştırıldığı kontrol noktasından devralınır.",
      "Sidecar incelemesi artık sahte kesik akış hatası vermez, AutoTest birinci sınıf bir pencere yüzeyi olur ve paketleme kaynaktan eski kernel binary’sini reddeder.",
    ],
  },
  {
    version: "0.21.0",
    date: "2026-11-13",
    highlights: [
      "Projeler, oturumlar, eklentiler, modeller ve zamanlanmış görevler tek bir masaüstü uygulamasında yaşar.",
      "Her oturum için ajan, plan veya hedef modunu seçin; her araç çağrısı çalışmadan önce izin katmanından geçer.",
      "İşi beş yerleşik alt ajana devredin (keşifçi, kod inceleyici, test çalıştırıcı, düzeltici ve arayüz tasarımcısı); her biri kendi bağlamıyla çalışır.",
      "Herhangi bir OpenAI uyumlu uç noktaya veya yerel model çalışma ortamına bağlanın; çalışan oturumda model değiştirin.",
      "Masaüstünün kendisini eklentilerle genişletin: komutlar, paneller, yüzen araçlar, çalışma paneli görünümleri, ajan araçları, temalar, MCP sunucuları ve arka plan servisleri.",
      "Veriler bu makinede kalır: oturumlar, günlükler ve kimlik bilgileri yerelde tutulur, uygulama telemetri göndermez.",
      "Değişiklikleri diff panelinde inceleyin, arka plan komutlarını izleyin ve oturumun dokunduğu dosyaları çıktı listesinden yeniden açın.",
      "Uygulama açıkken zamanlanmış ajan görevlerini çalıştırın ve konuşma içinde etkileşimli kartlar görüntüleyin.",
    ],
  },
];
