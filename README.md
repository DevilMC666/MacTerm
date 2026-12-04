# MacTerm 2.0

macOS için MobaXterm tarzı SSH istemcisi.

**Terminal**
- SSH sekmeleri, klasörlü oturum listesi. Şifreler macOS Keychain ile şifrelenerek saklanır.
- Kullanıcı adı ve şifre zorunlu değil. Boş bırakılırsa bağlanırken terminalde `login as:` / `password:` diye sorulur, yanlış şifrede tekrar sorulur.
- Yerel terminal (⌘T)
- Hızlı bağlantı: ana sayfadaki kutuya `kullanici@sunucu:port` yazıp Enter

**Bağlantı (Terminal'deki ssh gibi)**
- `~/.ssh/config` okunur: takma adlar, HostName, Port, User, IdentityFile, ProxyJump (atlama sunucusu) ve ProxyCommand desteklenir.
- Giriş sırası: şifresi kayıtlı oturumlarda önce şifre. Diğerlerinde Terminal'deki ssh gibi SSH agent → `~/.ssh` anahtarları → keyboard-interactive → şifre. Her oturum için son başarılı yöntem hatırlanır ve ilk o denenir. Anahtarlar sunucunun deneme sınırını doldurursa otomatik olarak anahtarsız yeniden bağlanılır.
- Hız: şifresi kayıtlı oturumlarda şifre doğrudan gönderilir (`none` sorgusu ve keyboard-interactive turu yok). 40 ms gecikmeli ağda bağlantı ~250 ms sürer (2.2'de ~290 ms). Ayrıntılı günlük kapalıyken ek kayıt tutulmaz.
- Şifre kayıtlı değilse ya da yanlışsa terminalde sorulur (3 deneme). Elle girilen kullanıcı adı/şifre için, bağlantı kurulduktan sonra terminalin üstünde "kaydedilsin mi?" çubuğu çıkar (Kaydet / Sadece kullanıcı adı / Şimdi değil / Bu oturum için sorma). Çubuk bağlantıyı ya da yazmayı bekletmez; şifre macOS Keychain ile şifrelenerek saklanır. İki aşamalı doğrulama soruları (Duo, OTP, "Verification code") da terminalde sorulur; cevap verirken zaman aşımı işlemez.
- Zaman aşımları aşama aşama tutulur ve hata mesajı takılan aşamayı söyler: DNS, TCP bağlantısı, SSH karşılaması (banner), anahtar değişimi, kimlik doğrulama. Hata olursa bağlantı günlüğünün son satırları da gösterilir. "Ayrıntılı bağlantı günlüğü" seçeneği `ssh -v` gibi tüm adımları gösterir.
- macOS 15+: iç ağ adreslerine bağlanmak için Sistem Ayarları → Gizlilik ve Güvenlik → **Yerel Ağ** altında MacTerm'e izin verin.

**Seri port** (Oturum → Seri port)
- Bağlı USB-seri dönüştürücüler listelenir (üretici, VID:PID, seri no ile). Kabloyu sonradan taktıysanız ⟳ ile listeyi yenileyin.
- Hız (300–921600 bps), veri bitleri, dur bitleri, eşlik, akış kontrolü (RTS/CTS, XON/XOFF), Enter'ın göndereceği satır sonu (CR / CR+LF / LF), yerel yankı
- Sekmeye sağ tık → **BREAK gönder** (Cisco/Juniper parola kurtarma, ROMMON)
- macOS'ta `/dev/cu.*` aygıtları kullanılır (`/dev/tty.*` aygıtları açılışta takılabilir)

**Klavye**
- Option (⌥) tuşu karakter üretir: Türkçe ve diğer uluslararası klavyelerde `@ | # [ ] { } \ ~` yazılabilir. ⌥←/⌥→ kelime atlar, ⌥⌫ önceki kelimeyi siler.
- Option'ı Meta/Alt olarak kullanmak isteyenler (emacs vb.) Ayarlar'dan açabilir.

**Kopyalama ve renklendirme**
- Seçtiğiniz metin otomatik olarak panoya kopyalanır. Seçim varken sağ tık yalnızca kopyalar, asla yapıştırmaz. Seçim yokken sağ tık yapıştırır.
- Sözdizimi renklendirme: hata/down kırmızı, uyarı sarı, ok/up yeşil. Cisco arayüz adları ve MAC adresleri camgöbeği, IP adresleri mor. Cisco syslog önem seviyeleri (`%LINK-3-…`), `permit`/`deny`, cihaz istemi, Linux izinleri, `root`, log seviyeleri ve sistem yolları da renklendirilir.
- Zaten renkli gelen çıktıya (`ls --color`, renkli istemler) ve tam ekran programlara (vim, top, less) dokunulmaz.
- Profil seçimi: Otomatik / Linux / Cisco / Genel / Kapalı. Varsayılan Ayarlar'dan, oturuma özel olarak Oturum → Terminal ayarları'ndan, anlık olarak da sekmeye sağ tık menüsünden değiştirilebilir.

**MultiExec**
- ⌘⇧M ile açılır. Bütün terminaller ızgara düzeninde görünür.
- Alttaki satıra yazılan komut işaretli tüm oturumlara gider. "Klavyeyi senkronla" açıkken her tuş vuruşu da gider.
- **Hepsine yapıştır** (⌘⇧V veya araç çubuğundaki 📋): panodaki metni bütün hedeflere yapıştırır.

**SFTP** (sol paneldeki SFTP sekmesi)
- Bağlanınca otomatik açılır. Sütunlar: ad, boyut, tarih, sahip, grup, izinler.
- Finder'dan sürükle-bırak ile yükleme, çift tıkla indirme, klasör aktarımı
- **Aktarım listesi:** ilerleme çubuğu ve ✕ ile iptal. İptal edilen aktarımın yarım dosyası silinir.
- Uzaktaki dosyayı yerleşik düzenleyicide açıp kaydetme (⌘S), izin değiştirme, yeni dosya/klasör
- "Terminal klasörünü takip et": bash/zsh'de `cd` yaptıkça panel de o klasöre geçer

**Sunucular** (araç çubuğu → Sunucular)
- **FTP** (pasif + aktif mod, kullanıcı/parola veya anonim, salt okunur seçeneği)
- **TFTP** (switch/router yedekleri için; blksize ve tsize seçenekleri desteklenir)
- **HTTP** (klasörü tarayıcıdan indirilebilir yapar)

**Araçlar**
- SSH tünelleri (`ssh -L` karşılığı), port tarayıcı (hazır port grupları: web, uzak erişim, veritabanı, Splunk, ağ cihazı… veya özel liste), ağ tarayıcı, ping, traceroute, SSH anahtar üretici

## Kurulum

`.dmg` dosyasını açıp MacTerm'i Applications klasörüne sürükleyin. Uygulama Apple sertifikasıyla imzalı olmadığı için ilk açılıştan önce bir kez şu komutu çalıştırın:

```bash
xattr -cr /Applications/MacTerm.app
```

Kaynaktan çalıştırmak için: `npm install && npm start`. Mac'te DMG üretmek için: `npm run dist`.

## Gizlilik

- Uygulama kendiliğinden hiçbir yere bağlanmaz. Telemetri, güncelleme kontrolü, çökme raporu veya analiz yoktur.
- Ağ bağlantıları yalnızca sizin başlattığınız işlemlerde açılır: SSH/SFTP oturumu, tünel, tarama, ping/traceroute ve sizin başlattığınız sunucular.
- Arayüz katmanı internete hiçbir istek atamaz. Uygulamanın kendi yerel dosyaları dışındaki her istek engellenir.
- Chromium'un arka plan ağ özellikleri kapalıdır: bileşen güncelleme, alan adı ön çözümleme, Safe Browsing, çeviri, yazım denetimi sözlüğü indirme.
- Ağ tarayıcıdaki "DNS adlarını çöz" seçeneği varsayılan olarak kapalıdır. Açarsanız bulunan IP adresleri sistemin DNS sunucusuna sorulur.
- FTP sunucusunda aktif mod (PORT/EPRT) yalnızca bağlanan istemcinin kendi adresine izinlidir (FTP bounce saldırısına karşı).
- Doğrulama (2.4.0, paketlenmiş uygulama): açılışta ve tüm özellikler kullanıldıktan sonra 60'ar saniye boşta beklenerek `strace` ve Chromium ağ günlüğüyle izlendi. 63 bağlantının hepsi kullanıcının hedeflediği adrese gitti; internete bağlantı, DNS sorgusu ve arka plan URL isteği görülmedi. Arayüzden `fetch`, resim ve `sendBeacon` ile yapılan internet denemelerinin hiçbiri dışarı çıkmadı. Üretim bağımlılıklarında (ssh2 dışında) ağ kodu yok; otomatik güncelleyici yok.
- Önceki doğrulama: uygulama `strace` ve Chromium ağ günlüğü (`--log-net-log`) altında çalıştırıldı. Boşta beklerken ve tüm özellikler kullanılırken açılan bağlantıların tamamı kullanıcının hedeflediği adreslere (testte 127.0.0.1) gitti. Başka hiçbir bağlantı, DNS sorgusu veya URL isteği görülmedi.

## Notlar

- TFTP'nin standart portu 69'dur. Port açılamazsa ayarlardan 6969 gibi bir port seçin.
- Ağ tarayıcı, cihazları yaygın portlara TCP ile dokunarak bulur. ICMP ping root yetkisi ister, bu yüzden kullanılmaz. İlk taramada macOS "yerel ağ erişimi" izni isteyebilir.
- Yerel terminal, gerçek bir PTY için `python3` kullanır (Xcode Command Line Tools veya Homebrew ile gelir). Python yoksa macOS'un `script` komutuna geçer; bu durumda pencere boyutu değişiklikleri kabuğa iletilmez.
- Oturumlar `~/Library/Application Support/MacTerm/sessions.json` dosyasındadır.

## Geliştirme

```
main.js              Electron ana süreç, IPC
preload.js           Arayüze açılan güvenli API
src/ssh-manager.js   SSH/SFTP, iptal edilebilir aktarımlar
src/tunnels.js       SSH tünelleri
src/servers.js       FTP / TFTP / HTTP sunucuları
src/tools.js         Port/ağ tarayıcı, ping, anahtar üretici
src/localshell.js    Yerel terminal (PTY)
renderer/highlight.js Sözdizimi renklendirme
src/sshconfig.js     ~/.ssh/config okuyucusu
src/serial.js        Seri port (serialport, hazır N-API ikilisi)
src/store.js         Oturum, tünel ve sunucu ayarları deposu
renderer/            Arayüz (xterm.js)
test/                Gerçek sshd'ye karşı uçtan uca testler
```
