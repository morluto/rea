<div align="center">

<img src="../assets/rea-logo.png" alt="REA: Hər şeyi tərs mühəndislikdən keçirin loqosu" width="200">

# REA: Hər şeyi tərs mühəndislikdən keçirin

**Bəyəndiyiniz bir funksiya gördünüz? Onun necə işlədiyini binar səviyyəyə qədər anlayın.**

Kodlaşdırma agentinizə bir tətbiq, oyun və ya vebsayt haqqında sual verin. REA agentinizə onun içinə baxmağa,<br />
funksiyanın necə işlədiyini izah etməyə, sübutları göstərməyə və layihəniz üçün onun bir versiyasını qurmağa imkan verir.

[![GitHub ulduzları](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Aylıq npm yükləmələri](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT lisenziyası](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md) · **Azərbaycanca**</sub>

<a href="https://rea.tools/az/get-started/"><img alt="Başlayın" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Discord-da bizə qoşulun" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="REA-nı X-də izləyin" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Kodlaşdırma agentiniz REA-dan /usr/bin/true proqramının nə etdiyini soruşur. REA proqramı Hopper-də açır, 0x100000368 ünvanındakı giriş nöqtəsini tapır və iki təlimatı göstərir: mov w0, #0x0 və ret. Proqram uğurla başa çatdığını bildirir və bağlanır." width="1000" />

<sub>REA agent üçün real bir proqramı Hopper-də açır. Cavab onun arxasındakı təlimatlarla birlikdə gəlir.</sub>

</div>

## REA nə edir

Bir tətbiqdə öz məhsulunuzda görmək istədiyiniz funksiya gördünüz? Agentinizdən
onu REA ilə araşdırmasını istəyin. Agent tətbiqi mənbə kodu olmadan araşdıra,
funksiyanın necə işlədiyini izah edə, sübutları göstərə və layihəniz üçün onun
bir versiyasını qura bilər.

REA agentinizi yerli binar faylları, JavaScript və Electron tətbiqlərini, .NET
assembly-lərini və vebsaytları araşdıran alətlərə qoşur. Eyni alətlərdən
terminalınızdan da istifadə edə bilərsiniz. Analiz öz kompüterinizdə işləyir və
nəticələr hər bir nəticənin arxasındakı sübutları və məhdudiyyətləri ehtiva edir.

## Başlayın

**[rea.tools saytındakı quraşdırma bələdçisini izləyin](https://rea.tools/az/get-started/)**.
Bələdçi kompüteriniz və agentiniz üçün hər addımı izah edir və agentinizin
REA-nı sizin əvəzinizə quraşdırması üçün yapışdıra biləcəyiniz bir prompt verir.

Heç vaxt AI agentindən istifadə etməmisiniz? [Başlayanlar üçün bələdçidən](https://rea.tools/az/guides/new-to-ai-agents/)
başlayın. Bu termin sizin üçün yenidir? [Tərs mühəndisliyin nə olduğunu](https://rea.tools/az/guides/what-is-reverse-engineering/)
oxuyun.

[Node.js](https://rea.tools/az/get-started/#install-node) quraşdırılmış halda bu
əmri analiz etməyi planlaşdırdığınız layihədən kənarda, etibarlı bir qovluqdan işlədin:

```bash
npx rea-agents setup
```

Agentinizi seçin, quraşdırma planını təsdiqləyin, sonra agentinizi yenidən
başladın. Quraşdırma əvvəlcə mövcud konfiqurasiyanızın ehtiyat nüsxəsini yaradır.
Yerli kod analizi sizdə varsa Hopper, Ghidra, IDA və ya Kuna-dan istifadə edə
bilər; quraşdırma sizdən soruşduqdan sonra Hopper-i sizin üçün quraşdıra bilər.
Sonra [ilk araşdırmanızı](https://rea.tools/az/first-investigation/) sınayın.

Sonradan yeniləmək üçün `npx rea-agents@latest setup` əmrini yenidən işlədin və
ya agentinizdən REA-nı yeniləməsini istəyin. REA-nı yalnız bu repozitoriyadan,
[rea.tools](https://rea.tools/az/) saytından və ya
[rea-agents npm paketindən](https://www.npmjs.com/package/rea-agents) əldə edin.

Quraşdırma [dəstəklənən agentlərlə](../getting-started/installation.md#supported-agents)
işləyir; lokal MCP serverlərini dəstəkləyən digər agentlər
[əl ilə qeydiyyatdan](../getting-started/installation.md#mcp-registry) istifadə
edə bilər. [Quraşdırma bələdçisi](../getting-started/installation.md) yeniləmələri
və problemlərin həllini də əhatə edir.

## Nümunələr

Hər nümunə agentə verilən bir sualla başlayır. REA-nın qaytardığı sübutları və
nəticənin necə yoxlandığını görmək üçün nümunəni oxuyun.

### Dinozavr oyunu: oyunun sürətini dəyişin

<a href="https://rea.tools/az/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Sürət sürgüsü əlavə olunmuş, yenidən qurulmuş dinozavr oyunu tullanma anında; yanında agentin cavabı: sürət 6-dan başlayır və 13-dən az olduğu müddətdə hər yeniləmədə 0,001 artır." width="800" /></a>

Oyunu sürətləndirən qaydanı tapın, sonra oyunu sürət sürgüsü ilə yenidən qurun.
[Yenidən qurulmuş oyunu oynayın](https://rea.tools/az/examples/dino-lab/)

### Notion: kopyalamanı səhifədən mübadilə buferinə qədər izləyin

<a href="https://rea.tools/az/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Notion-un kopyalama əməliyyatının yolu: səhifədən preload və əsas proses vasitəsilə Electron-un mübadilə buferinə qədər, notion:clipboard:write kanalı ilə birləşir." width="800" /></a>

Notion-un masaüstü tətbiqinin mətni və HTML-i necə kopyaladığını hər addımdakı
kodla birlikdə addım-addım izləyin. [Nümunəni oxuyun](https://rea.tools/az/showcase/notion/)

### Aegis: Android tətbiqinin giriş kodlarını yenidən qurun

<a href="https://rea.tools/az/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Saat vaxtını 30 saniyəlik bloka və altırəqəmli koda çevirən demo; yanında agentin cavabı: tətbiq blok nömrəsini hesab açarı ilə qarışdırır." width="800" /></a>

Aegis autentifikatorunun altırəqəmli giriş kodlarını necə yaratdığını tapın, sonra
hesablamanı dəyişdirə biləcəyiniz bir saatla yenidən qurun. [Nümunəni oxuyun](https://rea.tools/az/showcase/aegis/)

### DX-Ball: oyunun səs panoramasını bərpa edin

<a href="https://rea.tools/az/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="DX-Ball səs panoraması hesablaması: 0x00406400 ünvanındakı funksiyadan 3 205 orijinal halla yoxlanmış, saxlanılan C koduna qədər." width="800" /></a>

Kərpicin mövqeyinin zərbə səsini hansı tərəfdən eşitdiyinizi necə müəyyən etdiyini
bərpa edin və yenidən yazılmış C kodunu 3 205 halda orijinalla yoxlayın.
[Nümunəni oxuyun](https://rea.tools/az/showcase/dx-ball/) ·
[Bərpa repozitoriyası](https://github.com/N0zoM1z0/dx-ball)

### CTF: flag yoxlayıcısını həll edin

<a href="https://rea.tools/az/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Flag yoxlayıcısının maskalarından birinin tək bir mövqeyi seçməsi; yanında agentin cavabı: 26 maska 26 tənlik verir və onları həll etmək flag-ı verir." width="800" /></a>

DownUnderCTF-in masked squares tapşırığındakı yoxlamaları tapın, onları tənliklərə
çevirin və flag-ı orijinal proqramla təsdiqləyin.
[Nümunəni oxuyun](https://rea.tools/az/showcase/ctf/)

### TH04: DOS oyununun güllə halqalarını bərpa edin

<a href="https://rea.tools/az/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="16 güllədən ibarət iki halqa: biri sabit, digəri oyunçuya tuşlanmış; aralarında 16 bucaq vahidi var." width="800" /></a>

PC-98 oyununun güllə halqasını necə yerləşdirdiyini və oyunçuya necə tuşladığını tapın.
[Nümunəni oxuyun](https://rea.tools/az/showcase/th04/) ·
[Bərpa repozitoriyası](https://github.com/N0zoM1z0/th04)

[Bütün nümunələrə baxın](https://rea.tools/az/showcase/)

REA-dan maraqlı bir şey üçün istifadə etmisiniz? Hədəfi, sualınızı və nə
tapdığınızı [issue](https://github.com/morluto/rea/issues) və ya
[pull request](https://github.com/morluto/rea/pulls) vasitəsilə paylaşın.

## REA necə işləyir

1. **Siz soruşursunuz:** kompüterinizdəki tətbiq, oyun və ya vebsayt haqqında
   agentinizə sual verirsiniz.
2. **REA içəri baxır:** agentiniz üçün Hopper, Ghidra və ya IDA kimi alətlərlə
   hədəfi araşdırır və funksiyanın arxasındakı kodu tapır.
3. **Agentiniz sübutları oxuyur:** kodu, onun harada istifadə olunduğunu və nəyin
   hələ naməlum qaldığını görür. REA-ya əlavə suallar verə bilər.
4. **Agentiniz öyrəndiklərindən istifadə edir:** funksiyanı izah edir və ya
   layihəniz üçün onun bir versiyasını qurub test edir.

Agentlər REA-ya MCP vasitəsilə qoşulur, əmr sətri aləti isə eyni addımları işlədir.

<a id="current-status"></a>

## Nələri analiz edə bilərsiniz

REA yerli binar faylları, JavaScript və Electron tətbiqlərini, vebsaytları, .NET
assembly-lərini, Android tətbiqlərini, firmware-i, həmçinin qeydə alınmış icra
zamanı və şəbəkə fəaliyyətini əhatə edir.
[Dəstəklənən hədəflər və tələblər](../reference/supported-targets.md) sənədinə və
[bələdçilərə](https://rea.tools/az/guides/) baxın.

<a id="choosing-a-deep-analysis-provider"></a>

Yerli dekompilyasiya üçün hədəf formatınızı və host əməliyyat sistemini
dəstəkləyən provayder seçin.
[Dərin analiz provayderinin seçilməsi](../reference/supported-targets.md#choosing-a-deep-analysis-provider)
bölməsinə baxın. Artıq Ghidra və ya IDA istifadə edirsiniz?
[Ghidra və ya IDA-dan AI agenti ilə istifadə](https://rea.tools/az/guides/ghidra-ida-ai-agent/)
bələdçisinə baxın.

## Əlavə imkanlar

- **Əmr sətri aləti.** Eyni analizi terminalınızdan işlədin, məsələn,
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  [CLI və Evidence bələdçisinə](../getting-started/cli.md) baxın.
- **Agentlər üçün məşq mühitləri.** Qeydə alınmış veb sessiyasının və ya Linux
  masaüstü tətbiqinin lokal nüsxəsini qurun ki, agent tapşırığı məşq edib
  nəticəsini yoxlaya bilsin. [RL mühiti qurun](https://rea.tools/az/guides/rl-environments/)
  bələdçisinə baxın.

## Suallar

Hopper-in sizə lazım olub-olmadığını, tətbiqinizin hara isə yüklənib-yüklənmədiyini
və ya nəsə xarab olanda nə etməli olduğunuzu düşünürsünüz? Cavablar
[Tez-tez verilən suallar](https://rea.tools/az/faq/) səhifəsindədir; istənilən vaxt
[Discord-da](https://discord.gg/GkcryMnJDM) da soruşa bilərsiniz.

## Sənədlər

Vebsaytdakı [praktik bələdçilərdən](https://rea.tools/az/guides/) başlayın.
Dəqiq seçimlər, ilkin şərtlər və nəticə müqavilələri üçün:

- [Quraşdırma və tənzimləmə](../getting-started/installation.md): agent qeydiyyatı, provayder konfiqurasiyası, yeniləmələr və silinmə.
- [Hazırlıq və problemlərin həlli](../getting-started/installation.md#check-readiness-for-your-task): bir agentin və ya analiz mühərrikinin diaqnostikası.
- [CLI və Evidence](../getting-started/cli.md): əmrlər, provayder seçimi, snapshot-lar, import/export və çıxış statusları.
- [MCP müqavilələri](../reference/mcp-contracts.md) və [agent prompt-ları](../getting-started/mcp-prompts.md): alət nəticələri, sessiyalar və istiqamətləndirilmiş araşdırmalar.
- [Alət kataloqu](../reference/mcp-contracts.md#generated-catalog): alətlərin, provayderlərin və CLI əmrlərinin avtomatik yaradılmış inventarı.

Zəiflikləri [SECURITY.md](../../SECURITY.md) vasitəsilə bildirin.

## İcma

- **[Discord](https://discord.gg/GkcryMnJDM)**: suallar verin və araşdırdıqlarınızı paylaşın.
- **[X (@reatools)](https://x.com/reatools)**: yeni buraxılışlar və yeni nümunələr.
- **[GitHub issues](https://github.com/morluto/rea/issues)**: xəta bildirin və ya yeni funksiya ya da fayl formatı istəyin.

## Töhfə vermək

REA-ya köməyinizi məmnuniyyətlə qəbul edirik! Xəta bildirmək və ya funksiya təklif
etmək üçün [issue açın](https://github.com/morluto/rea/issues), kodu və ya sənədləri
təkmilləşdirmək üçün isə [pull request göndərin](https://github.com/morluto/rea/pulls).
İnkişaf mühitinin qurulması və yoxlamalar üçün [CONTRIBUTING.md](../../CONTRIBUTING.md)
faylına, yoxlama mərhələləri üçün isə [test bələdçisinə](../development/testing.md) baxın.

REA-dan istifadə edən, xətalar barədə məlumat verən, build-ləri test edən və
düzəlişlərlə töhfə verən hər kəsə təşəkkürlər.

<a href="https://rea.tools/az/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA töhfəçiləri" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="REA GitHub ulduz tarixçəsi" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Məsuliyyətdən imtina

Məsuliyyətli istifadə qaydaları üçün [DISCLAIMER.md](../../DISCLAIMER.md) faylına baxın.

Layihənin qanunsuz və ya icazəsiz istifadəyə dair mövqeyi bütün REA versiyalarını,
yayım kanallarını və platformaları əhatə edir; hər bir nüsxə tətbiq olunan
lisenziyalarını saxlayır.

REA qanuni tədqiqat, təhsil, qarşılıqlı uyğunluq, proqram təminatının qorunması
və sizə məxsus olan və ya araşdırmağa icazəniz olan proqram təminatının analizi üçündür.

## Lisenziya

[MIT](../../LICENSE)

REA tərəfindən yazılmış kod MIT lisenziyası altındadır. Üçüncü tərəf materialları
öz lisenziyalarını və müəllif hüququ bildirişlərini saxlayır; asılılıq inventarı,
qorunan lisenziya mətnləri və xarici alət şərtləri üçün
[Üçüncü tərəf bildirişləri](../../THIRD_PARTY_NOTICES.md) sənədinə baxın.

**IDA Pro / Hex-Rays dekompilyatorları, Hopper və JEB daxil olmaqla kommersiya
alətlərini qanuni yolla əldə etməli və onların tətbiq olunan lisenziyaları
çərçivəsində istifadə etməyə icazəniz olmalıdır.** REA heç bir alət lisenziyası,
açar və ya aktivləşdirmə hüququ vermir. Sınaq və demo versiyalar istifadəçi,
funksiya, avtomatlaşdırma və çıxışın paylaşılması məhdudiyyətləri daxil olmaqla,
təchizatçı şərtlərinə tabedir. Sındırılmış nüsxələr, oğurlanmış açarlar,
açarların icazəsiz paylaşılması və lisenziya məhdudiyyətlərinin yan keçilməsinə
icazə verilmir. Bu təlimat MIT və ya üçüncü tərəf lisenziyalarını dəyişdirmir.
