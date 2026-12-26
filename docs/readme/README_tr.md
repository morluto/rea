<div align="center">

<img src="../assets/rea-logo.png" alt="REA: Her Şeyin Tersine Mühendisliği logosu" width="200">

# REA: Her Şeyin Tersine Mühendisliği

**Beğendiğiniz bir özellik mi gördünüz? Nasıl çalıştığını ikili kod düzeyine kadar anlayın.**

Kodlama ajanınıza bir uygulama, oyun veya web sitesi hakkında soru sorun. REA, ajanınızın içine bakmasını,<br />
bir özelliğin nasıl çalıştığını açıklamasını, kanıtları göstermesini ve projeniz için bir sürümünü yapmasını sağlar.

[![GitHub yıldızları](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Aylık npm indirmeleri](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT lisansı](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · **Türkçe** · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/tr/get-started/"><img alt="Hemen başlayın" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Discord'da bize katılın" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="REA'yı X'te takip edin" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Kodlama ajanınız REA'ya /usr/bin/true programının ne yaptığını sorar. REA programı Hopper'da açar, 0x100000368 adresindeki giriş noktasını bulur ve iki komutu gösterir: mov w0, #0x0 ve ret. Program başarılı olduğunu bildirir ve kapanır." width="1000" />

<sub>REA, bir ajan için gerçek bir programı Hopper'da açıyor. Yanıt, arkasındaki komutlarla birlikte gelir.</sub>

</div>

## REA ne yapar

Bir uygulamada kendi ürününüze eklemek istediğiniz bir özellik mi gördünüz?
Ajanınızdan bunu REA ile araştırmasını isteyin. Ajan, kaynak kodu olmadan
uygulamayı inceleyebilir, özelliğin nasıl çalıştığını açıklayabilir, kanıtları
gösterebilir ve projeniz için bir sürümünü yapabilir.

REA, ajanınızı yerel makine kodu içeren ikili dosyaları, JavaScript ve Electron
uygulamalarını, .NET derlemelerini ve web sitelerini inceleyen araçlara bağlar.
Aynı araçları terminalden de kullanabilirsiniz. Analiz kendi bilgisayarınızda
çalışır; sonuçlar her vardığı sonucun dayandığı kanıtları ve sınırlamaları içerir.

## Başlarken

**[rea.tools'taki kurulum rehberini izleyin](https://rea.tools/tr/get-started/)**.
Rehber, bilgisayarınıza ve ajanınıza göre her adımı anlatır; ayrıca ajanınızın
REA'yı sizin yerinize kurması için yapıştırabileceğiniz bir istem de verir.

Daha önce hiç yapay zekâ ajanı kullanmadınız mı? [Yeni başlayanlar rehberiyle](https://rea.tools/tr/guides/new-to-ai-agents/) başlayın. Bu terimi ilk kez mi duyuyorsunuz? [Tersine mühendislik nedir?](https://rea.tools/tr/guides/what-is-reverse-engineering/) yazısını okuyun.

[Node.js](https://rea.tools/tr/get-started/#install-node) kuruluysa, bu komutu
inceleyeceğiniz projenin dışında, güvendiğiniz bir klasörde çalıştırın:

```bash
npx rea-agents setup
```

Ajanınızı seçin, kurulum planını onaylayın ve ardından ajanınızı yeniden
başlatın. Kurulum önce mevcut yapılandırmanızı yedekler. Yerel kod analizi,
elinizde varsa Hopper, Ghidra, IDA veya Kuna'yı kullanabilir; kurulum size
sorduktan sonra Hopper'ı sizin için yükleyebilir. Ardından
[ilk araştırmanızı](https://rea.tools/tr/first-investigation/) deneyin.

Daha sonra güncellemek için `npx rea-agents@latest setup` komutunu yeniden
çalıştırın ya da ajanınızdan REA'yı güncellemesini isteyin. REA'yı yalnızca bu
depodan, [rea.tools](https://rea.tools/tr/) adresinden veya
[rea-agents npm paketinden](https://www.npmjs.com/package/rea-agents) edinin.

Kurulum, [desteklenen ajanlarla](../getting-started/installation.md#supported-agents)
çalışır; yerel MCP sunucularını destekleyen diğer ajanlar
[elle kaydı](../getting-started/installation.md#mcp-registry) kullanabilir.
[Kurulum rehberi](../getting-started/installation.md) güncellemeleri ve sorun
gidermeyi de anlatır.

## Örnek çalışmalar

Her örnek, bir ajana sorulan tek bir soruyla başlar. REA'nın döndürdüğü
kanıtları ve sonucun nasıl doğrulandığını görmek için örnek çalışmayı okuyun.

### Dinozor oyunu: koşma hızını değiştirin

<a href="https://rea.tools/tr/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Hız kaydırıcısı eklenmiş, yeniden yapılmış dinozor oyunu zıplarken; yanında ajanın yanıtı: hız 6'dan başlar, 13'ün altında olduğu sürece her güncellemede 0,001 artar." width="800" /></a>

Oyunu hızlandıran kuralı bulun, ardından oyunu bir hız kaydırıcısıyla yeniden yapın.
[Yeniden yapılan oyunu oynayın](https://rea.tools/tr/examples/dino-lab/)

### Notion: bir kopyalamayı sayfadan panoya kadar izleyin

<a href="https://rea.tools/tr/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Notion'ın kopyalama işleminin yolu: sayfadan preload ve ana süreç üzerinden Electron panosuna, notion:clipboard:write kanalıyla bağlanır." width="800" /></a>

Notion masaüstü uygulamasının metni ve HTML'yi nasıl kopyaladığını, her adımdaki
kodla birlikte adım adım izleyin. [Örnek çalışmayı okuyun](https://rea.tools/tr/showcase/notion/)

### Aegis: bir Android uygulamasının giriş kodlarını yeniden oluşturun

<a href="https://rea.tools/tr/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Bir saati 30 saniyelik bir bloğa ve altı haneli bir koda dönüştüren demo; yanında ajanın yanıtı: uygulama blok numarasını hesap anahtarıyla karıştırır." width="800" /></a>

Aegis kimlik doğrulayıcısının altı haneli giriş kodlarını nasıl ürettiğini bulun,
ardından hesaplamayı ileri geri oynatabileceğiniz bir saatle yeniden oluşturun.
[Örnek çalışmayı okuyun](https://rea.tools/tr/showcase/aegis/)

### DX-Ball: bir oyunun ses yönlendirmesini geri kazanın

<a href="https://rea.tools/tr/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="DX-Ball ses yönlendirme hesabı: 0x00406400 adresindeki fonksiyondan, orijinal programın 3.205 durumuyla karşılaştırılan bakımlı C koduna." width="800" /></a>

Bir tuğlanın konumunun, çarpma sesini hangi taraftan duyacağınızı nasıl
belirlediğini ortaya çıkarın ve yeniden yazılan C kodunu orijinalle 3.205 durumda
karşılaştırın.
[Örnek çalışmayı okuyun](https://rea.tools/tr/showcase/dx-ball/) ·
[Yeniden yapım deposu](https://github.com/N0zoM1z0/dx-ball)

### CTF: bir bayrak denetleyicisini çözün

<a href="https://rea.tools/tr/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Bayrak denetleyicisinin maskelerinden birinin tek bir konumu seçmesi; yanında ajanın yanıtı: 26 maske 26 denklem verir ve bunları çözmek bayrağı verir." width="800" /></a>

DownUnderCTF'in masked squares görevindeki denetimleri bulun, bunları denklemlere
dönüştürün ve bayrağı orijinal programla doğrulayın.
[Örnek çalışmayı okuyun](https://rea.tools/tr/showcase/ctf/)

### TH04: bir DOS oyununun mermi halkalarını geri kazanın

<a href="https://rea.tools/tr/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="16 mermiden oluşan iki halka: biri sabit, diğeri oyuncuya nişan alıyor; aralarında 16 açı birimi var." width="800" /></a>

PC-98 oyununun bir mermi halkasını nasıl aralıkladığını ve oyuncuya nasıl
nişan aldığını bulun.
[Örnek çalışmayı okuyun](https://rea.tools/tr/showcase/th04/) ·
[Yeniden yapım deposu](https://github.com/N0zoM1z0/th04)

### ReaCut — CapCut proje taslaklarına yapılan başvuruları bulma

CapCut Desktop 9.8.0’ın yerel taslak dosyalarına nerede başvurduğunu bulun. İncelemede
editörün kitaplığında `draft_info.json` ve `draft_content.json` bulundu. ReaCut, REA
bulgularını uygulamanın ajan kitaplığına kaydediyor. ReaCut demosu altyazı hazırlama
sürecini gösteriyor.
[İncelemeyi okuyun](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Altyazı demosunu izleyin](https://reacut.app/#agent) ·
[ReaCut deposu](https://github.com/Xiangyu-CAS/ReaCut)

[Tüm vaka çalışmalarını görün](https://rea.tools/tr/showcase/)

REA'yı ilginç bir şey üzerinde mi kullandınız? Hedefi, sorunuzu ve bulduklarınızı
bir [issue](https://github.com/morluto/rea/issues) veya
[pull request](https://github.com/morluto/rea/pulls) ile paylaşın.

## REA nasıl çalışır

1. **Siz sorarsınız:** Bilgisayarınızdaki bir uygulama, oyun veya web sitesi
   hakkında ajanınıza soru sorarsınız.
2. **REA içine bakar:** Ajanınız için Hopper, Ghidra veya IDA gibi araçlarla
   hedefi inceler ve özelliğin arkasındaki kodu bulur.
3. **Ajanınız kanıtları okur:** Kodu, nerede kullanıldığını ve neyin hâlâ
   bilinmediğini görür. REA'ya ek sorular sorabilir.
4. **Ajanınız öğrendiklerini kullanır:** Özelliği açıklar ya da projeniz için
   bir sürümünü yapıp test eder.

Ajanlar REA'ya MCP üzerinden bağlanır; komut satırı aracı da aynı adımları
çalıştırır.

<a id="current-status"></a>

## Neleri analiz edebilirsiniz

REA; yerel makine kodu içeren ikili dosyaları, JavaScript ve Electron
uygulamalarını, web sitelerini, .NET derlemelerini, Android uygulamalarını,
donanım yazılımlarını ve kaydedilmiş çalışma zamanı ile ağ etkinliğini kapsar.
[Desteklenen hedefler ve gereksinimler](../reference/supported-targets.md)
belgesine ve [rehberlere](https://rea.tools/tr/guides/) bakın.

Ajanınız bir programın içine o çalışırken de bakabilir; örneğin Frida ile ya da
Linux'ta GDB veya Rizin ile programın belleğini okuyabilir.

<a id="choosing-a-deep-analysis-provider"></a>

Yerel kodu kaynak koda çevirmek (decompile) için hedef biçiminizi ve işletim
sisteminizi destekleyen bir sağlayıcı seçin.
[Derin analiz sağlayıcısı seçimi](../reference/supported-targets.md#choosing-a-deep-analysis-provider)
belgesine bakın. Zaten Ghidra veya IDA kullanıyor musunuz? [Ghidra veya IDA'yı bir yapay zekâ ajanıyla kullanın](https://rea.tools/tr/guides/ghidra-ida-ai-agent/) rehberine bakın.

## Kutudan çıkanlar

- **Bir komut satırı aracı.** Aynı analizi terminalinizden çalıştırın, örneğin
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  [CLI ve Evidence rehberine](../getting-started/cli.md) bakın.
- **Ajanlar için alıştırma ortamları.** Kaydedilmiş bir web oturumunun veya bir
  Linux masaüstü uygulamasının yerel bir kopyasını oluşturun; böylece ajan bir
  görevi deneyip sonucunu kontrol edebilir.
  [RL ortamı oluşturun](https://rea.tools/tr/guides/rl-environments/) rehberine bakın.

## Sorular

Hopper'a ihtiyacınız olup olmadığını, uygulamanızın bir yere yüklenip
yüklenmediğini ya da bir şey bozulduğunda ne yapacağınızı mı merak ediyorsunuz?
[SSS](https://rea.tools/tr/faq/) sayfasında yanıtlar var; dilediğiniz zaman
[Discord](https://discord.gg/GkcryMnJDM) üzerinden de sorabilirsiniz.

## Belgeler

Web sitesindeki [uygulamalı rehberlerle](https://rea.tools/tr/guides/) başlayın.
Kesin seçenekler, ön koşullar ve sonuç sözleşmeleri için:

- [Yükleme ve kurulum](../getting-started/installation.md): ajan kaydı, sağlayıcı yapılandırması, güncellemeler ve kaldırma.
- [Hazırlık durumu ve sorun giderme](../getting-started/installation.md#check-readiness-for-your-task): tek bir ajanı veya analiz motorunu teşhis edin.
- [CLI ve Evidence](../getting-started/cli.md): komutlar, sağlayıcı seçimi, anlık görüntüler, içe/dışa aktarma ve çıkış durumları.
- [MCP sözleşmeleri](../reference/mcp-contracts.md) ve [ajan istemleri](../getting-started/mcp-prompts.md): araç sonuçları, oturumlar ve rehberli araştırmalar.
- [Araç kataloğu](../reference/mcp-contracts.md#generated-catalog): araçların, sağlayıcıların ve CLI komutlarının otomatik oluşturulan listesi.

Güvenlik açıklarını [SECURITY.md](../../SECURITY.md) üzerinden bildirin.

## Topluluk

- **[Discord](https://discord.gg/GkcryMnJDM)**: soru sorun ve neyi araştırdığınızı paylaşın.
- **[X (@reatools)](https://x.com/reatools)**: yeni sürümler ve yeni örnek çalışmalar.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: bir hata bildirin ya da bir özellik veya dosya biçimi isteyin.

## Katkıda bulunma

REA için yardımınızı çok isteriz! Bir hata bildirmek veya özellik önermek için
[issue açın](https://github.com/morluto/rea/issues); kodu veya belgeleri
geliştirmek için [pull request gönderin](https://github.com/morluto/rea/pulls).
Geliştirme ortamı ve denetimler için [CONTRIBUTING.md](../../CONTRIBUTING.md),
doğrulama adımları için [test rehberine](../development/testing.md) bakın.

REA'yı kullanan, hata bildiren, sürümleri test eden ve düzeltmelere katkıda
bulunan herkese teşekkürler.

<a href="https://rea.tools/tr/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA katkıda bulunanları" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="REA GitHub yıldız geçmişi" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Sorumluluk reddi

Sorumlu kullanım yönergeleri için [DISCLAIMER.md](../../DISCLAIMER.md) dosyasına bakın.

Projenin yasa dışı veya yetkisiz kullanıma ilişkin tutumu tüm REA sürümleri,
dağıtım kanalları ve platformlar için geçerlidir; her kopya geçerli lisanslarını
korur.

REA; yasal araştırma, eğitim, birlikte çalışabilirlik, yazılımın korunması ve sahibi olduğunuz ya da inceleme yetkiniz bulunan yazılımların analizi için tasarlanmıştır.

## Lisans

[MIT](../../LICENSE)

REA tarafından yazılan kod MIT lisansı altında lisanslanır. Üçüncü taraf
materyaller kendi lisanslarını ve telif hakkı bildirimlerini korur; bağımlılık
envanteri, korunan lisans metinleri ve harici araç koşulları için [Üçüncü taraf
bildirimleri](../../THIRD_PARTY_NOTICES.md) dosyasına bakın.

**IDA Pro / Hex-Rays decompiler'ları, Hopper ve JEB dahil olmak üzere ticari
araçları yasal olarak edinmeli ve ilgili lisanslar kapsamında kullanma
yetkiniz olmalıdır.** REA hiçbir araç lisansı, anahtarı veya etkinleştirme hakkı
vermez. Deneme sürümleri ve demolar; kullanıcı, özellik, otomasyon ve çıktı
paylaşımı kısıtlamaları dahil olmak üzere satıcı koşullarına tabidir. Kırılmış
kopyalar, çalınmış anahtarlar, yetkisiz anahtar paylaşımı ve lisans
kısıtlamalarını aşma yetkili kullanım kapsamında değildir. Bu yönlendirme MIT
veya üçüncü taraf lisanslarını değiştirmez.
