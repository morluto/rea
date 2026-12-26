<div align="center">

<img src="../assets/rea-logo.png" alt="Logo REA: Reverse Engineer Anything" width="200">

# REA: Reverse Engineer Anything

**Suka dengan sebuah fitur? Pahami cara kerjanya sampai ke level biner.**

Tanyakan kepada agen coding Anda tentang sebuah aplikasi, game, atau situs web. REA membantunya membedah isinya,<br />
menjelaskan cara kerja sebuah fitur, menunjukkan buktinya, dan membuat versi serupa untuk proyek Anda.

[![Bintang GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Unduhan npm bulanan](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![Lisensi MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · **Bahasa Indonesia** · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/id/get-started/"><img alt="Mulai" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Bergabunglah dengan kami di Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="Ikuti REA di X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="Agen coding Anda bertanya kepada REA apa yang dilakukan /usr/bin/true. REA membukanya di Hopper, menemukan titik masuk di 0x100000368, dan menunjukkan dua instruksi mesinnya: mov w0, #0x0 dan ret. Program melaporkan berhasil lalu keluar." width="1000" />

<sub>REA membuka program sungguhan di Hopper untuk sebuah agen. Jawabannya disertai instruksi mesin yang mendasarinya.</sub>

</div>

## Apa yang dilakukan REA

Ada fitur di sebuah aplikasi yang ingin Anda hadirkan di produk sendiri?
Minta agen Anda menyelidikinya dengan REA. Agen dapat memeriksa aplikasi tanpa
kode sumbernya, menjelaskan cara kerja fitur tersebut, menunjukkan buktinya, dan
membuat versi serupa untuk proyek Anda.

REA menghubungkan agen Anda dengan alat untuk memeriksa biner native, aplikasi
JavaScript dan Electron, assembly .NET, serta situs web. Anda juga dapat memakai
alat yang sama dari terminal. Analisis berjalan di komputer Anda sendiri, dan
hasilnya mencakup bukti serta keterbatasan di balik setiap kesimpulan.

## Mulai

**[Ikuti panduan penyiapan di rea.tools](https://rea.tools/id/get-started/)**.
Panduan ini menjelaskan setiap langkah untuk komputer dan agen Anda, serta
memberi Anda prompt siap tempel agar agen Anda bisa menyiapkan REA
untuk Anda.

Belum pernah memakai agen AI? Mulai dengan [panduan untuk pemula](https://rea.tools/id/guides/new-to-ai-agents/). Baru mendengar istilahnya? Baca [apa itu rekayasa balik](https://rea.tools/id/guides/what-is-reverse-engineering/).

Jika [Node.js](https://rea.tools/id/get-started/#install-node) sudah terpasang,
jalankan perintah ini dari folder tepercaya di luar proyek yang ingin Anda
analisis:

```bash
npx rea-agents setup
```

Pilih agen Anda, setujui rencana penyiapan, lalu mulai ulang agen Anda. Proses
penyiapan membuat cadangan konfigurasi Anda yang sudah ada terlebih dahulu.
Analisis native dapat menggunakan Hopper, Ghidra, IDA, atau Kuna jika Anda
memilikinya; proses penyiapan dapat memasang Hopper untuk Anda setelah meminta
persetujuan. Setelah itu, coba
[investigasi pertama Anda](https://rea.tools/id/first-investigation/).

Untuk memperbarui nanti, jalankan lagi `npx rea-agents@latest setup`, atau minta
agen Anda memperbarui REA. Dapatkan REA hanya dari repositori ini,
[rea.tools](https://rea.tools/id/), atau
[paket npm rea-agents](https://www.npmjs.com/package/rea-agents).

Penyiapan berfungsi dengan [agen yang didukung](../getting-started/installation.md#supported-agents);
agen lain yang mendukung server MCP lokal dapat menggunakan
[pendaftaran manual](../getting-started/installation.md#mcp-registry).
[Panduan instalasi](../getting-started/installation.md) juga membahas pembaruan
dan pemecahan masalah.

## Studi Kasus

Setiap contoh berawal dari satu pertanyaan kepada agen. Baca studi kasusnya
untuk melihat bukti yang dikembalikan REA dan bagaimana hasilnya diperiksa.

### Game dinosaurus: ubah kecepatannya

<a href="https://rea.tools/id/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="Game dinosaurus yang dibuat ulang sedang melompat, dengan slider kecepatan, di samping jawaban agen: kecepatan dimulai dari 6 dan bertambah 0,001 setiap pembaruan, selama masih di bawah 13." width="800" /></a>

Temukan aturan yang membuat game makin cepat, lalu buat ulang game-nya dengan
slider kecepatan.
[Mainkan game yang dibuat ulang](https://rea.tools/id/examples/dino-lab/)

### Notion: ikuti proses salin dari halaman ke clipboard

<a href="https://rea.tools/id/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Jalur aksi salin di Notion, dari halaman melalui preload dan proses utama hingga ke clipboard Electron, yang dihubungkan oleh kanal notion:clipboard:write." width="800" /></a>

Telusuri bagaimana aplikasi desktop Notion menyalin teks dan HTML, langkah demi
langkah, beserta kode di setiap langkah.
[Baca studi kasus](https://rea.tools/id/showcase/notion/)

### Aegis: buat ulang kode OTP aplikasi Android

<a href="https://rea.tools/id/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="Demo yang mengubah waktu jam menjadi blok 30 detik dan kode enam digit, di samping jawaban agen: aplikasi mencampur nomor blok dengan kunci akun." width="800" /></a>

Temukan cara autentikator Aegis membuat kode OTP enam digitnya, lalu buat ulang
perhitungannya dengan jam yang bisa Anda geser.
[Baca studi kasus](https://rea.tools/id/showcase/aegis/)

### DX-Ball: ungkap arah suara dalam game

<a href="https://rea.tools/id/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="Perhitungan arah suara DX-Ball, dari fungsi di 0x00406400 hingga kode C hasil rekonstruksi yang dirawat dan diperiksa terhadap 3.205 kasus asli." width="800" /></a>

Ungkap bagaimana posisi sebuah bata menentukan dari arah mana Anda mendengar
benturannya, lalu periksa kode C hasil rekonstruksi terhadap aslinya dalam
3.205 kasus.
[Baca studi kasus](https://rea.tools/id/showcase/dx-ball/) ·
[Repositori rekonstruksi](https://github.com/N0zoM1z0/dx-ball)

### CTF: pecahkan soal flag checker

<a href="https://rea.tools/id/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="Salah satu mask flag checker yang memilih satu posisi, di samping jawaban agen: 26 mask menghasilkan 26 persamaan, dan menyelesaikannya menghasilkan flag." width="800" /></a>

Temukan pemeriksaan dalam tantangan masked squares DownUnderCTF, ubah menjadi
persamaan, lalu verifikasi flag-nya dengan program aslinya.
[Baca studi kasus](https://rea.tools/id/showcase/ctf/)

### TH04: ungkap pola peluru melingkar di game DOS

<a href="https://rea.tools/id/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="Dua formasi melingkar berisi 16 peluru, satu tetap dan satu diarahkan ke pemain, berjarak 16 satuan sudut." width="800" /></a>

Temukan cara game PC-98 ini mengatur jarak peluru dalam formasi melingkar dan
mengarahkannya ke pemain.
[Baca studi kasus](https://rea.tools/id/showcase/th04/) ·
[Repositori rekonstruksi](https://github.com/N0zoM1z0/th04)

### ReaCut — Menemukan rujukan ke draf proyek CapCut

Cari tahu di mana CapCut Desktop 9.8.0 merujuk ke berkas draf lokal. Penyelidikan
menemukan `draft_info.json` dan `draft_content.json` dalam pustaka editor. ReaCut
mencatat temuan REA dalam pustaka agen di aplikasi. Demo ReaCut menunjukkan alur kerja
pembuatan takarir.
[Baca hasil penyelidikan](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[Tonton demo takarir](https://reacut.app/#agent) ·
[Repositori ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[Lihat semua studi kasus](https://rea.tools/id/showcase/)

Pernah memakai REA untuk sesuatu yang menarik? Bagikan melalui
[issue](https://github.com/morluto/rea/issues) atau
[pull request](https://github.com/morluto/rea/pulls) beserta targetnya,
pertanyaan Anda, dan apa yang Anda temukan.

## Cara Kerja REA

1. **Anda bertanya** kepada agen tentang aplikasi, game, atau situs web di
   komputer Anda.
2. **REA membedah aplikasinya** untuk agen Anda, dengan alat seperti Hopper,
   Ghidra, atau IDA, dan menemukan kode di balik fitur tersebut.
3. **Agen Anda membaca buktinya**: kodenya, di mana kode itu dipakai, dan apa
   yang masih belum diketahui. Agen dapat mengajukan pertanyaan lanjutan ke REA.
4. **Agen Anda memakai apa yang dipelajarinya** untuk menjelaskan fitur tersebut,
   atau untuk membuat dan menguji versinya bagi proyek Anda.

Agen terhubung ke REA melalui MCP, dan alat baris perintah menjalankan langkah
yang sama.

<a id="current-status"></a>

## Apa Saja yang Bisa Dianalisis

REA mencakup biner native, aplikasi JavaScript dan Electron, situs web, assembly
.NET, aplikasi Android, firmware, serta rekaman aktivitas runtime dan jaringan.
Lihat [target yang didukung dan persyaratannya](../reference/supported-targets.md)
serta [panduan](https://rea.tools/id/guides/).

Agen Anda juga dapat melihat isi program saat program itu berjalan, misalnya
untuk membaca memorinya, dengan Frida, atau dengan GDB atau Rizin di Linux.

<a id="choosing-a-deep-analysis-provider"></a>

Untuk dekompilasi native, pilih penyedia yang mendukung format target dan sistem
operasi Anda. Lihat [memilih penyedia analisis mendalam](../reference/supported-targets.md#choosing-a-deep-analysis-provider). Sudah memakai Ghidra atau IDA? Lihat [memakai Ghidra atau IDA dengan agen AI](https://rea.tools/id/guides/ghidra-ida-ai-agent/).

## Juga tersedia

- **Alat baris perintah.** Jalankan analisis yang sama dari terminal, misalnya
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`.
  Lihat [panduan CLI dan Bukti](../getting-started/cli.md).
- **Lingkungan latihan untuk agen.** Buat salinan lokal dari rekaman sesi web
  atau aplikasi desktop Linux agar agen dapat berlatih menjalankan tugas dan
  memeriksa hasilnya. Lihat [Membangun lingkungan RL](https://rea.tools/id/guides/rl-environments/).

## Pertanyaan

Ingin tahu apakah Anda memerlukan Hopper, apakah aplikasi Anda ikut diunggah ke server, atau
apa yang harus dilakukan saat ada yang tidak berfungsi? [FAQ](https://rea.tools/id/faq/)
punya jawabannya, dan Anda selalu dipersilakan bertanya di
[Discord](https://discord.gg/GkcryMnJDM).

## Dokumentasi

Mulailah dari [panduan praktis di situs web](https://rea.tools/id/guides/).
Untuk rincian opsi, prasyarat, dan kontrak hasil:

- [Instalasi dan penyiapan](../getting-started/installation.md): pendaftaran agen, konfigurasi penyedia, pembaruan, dan penghapusan instalasi.
- [Kesiapan dan pemecahan masalah](../getting-started/installation.md#check-readiness-for-your-task): diagnosis satu agen atau mesin analisis.
- [CLI dan Bukti](../getting-started/cli.md): perintah, pemilihan penyedia, snapshot, impor/ekspor, dan kode keluar (exit status).
- [Kontrak MCP](../reference/mcp-contracts.md) dan [prompt agen](../getting-started/mcp-prompts.md): hasil alat, sesi, dan investigasi terpandu.
- [Katalog alat](../reference/mcp-contracts.md#generated-catalog): inventaris alat, penyedia, dan perintah CLI yang dihasilkan otomatis.

Laporkan kerentanan melalui [SECURITY.md](../../SECURITY.md).

## Komunitas

- **[Discord](https://discord.gg/GkcryMnJDM)**: ajukan pertanyaan dan bagikan apa yang sedang Anda selidiki.
- **[X (@reatools)](https://x.com/reatools)**: rilis dan contoh penggunaan baru.
- **[Issue GitHub](https://github.com/morluto/rea/issues)**: laporkan bug atau minta fitur maupun format file baru.

## Berkontribusi

Kami akan senang sekali jika Anda membantu REA!
[Buka issue](https://github.com/morluto/rea/issues) untuk melaporkan bug atau
menyarankan fitur, atau [kirim pull request](https://github.com/morluto/rea/pulls)
untuk memperbaiki kode atau dokumentasi. Lihat [CONTRIBUTING.md](../../CONTRIBUTING.md)
untuk penyiapan pengembangan dan pemeriksaan, serta
[panduan pengujian](../development/testing.md) untuk jalur verifikasi.

Terima kasih kepada semua orang yang menggunakan REA, melaporkan bug, menguji
build, dan menyumbangkan perbaikan.

<a href="https://rea.tools/id/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="Kontributor REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="Riwayat bintang GitHub REA" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## Penafian

Lihat [DISCLAIMER.md](../../DISCLAIMER.md) untuk panduan penggunaan yang bertanggung jawab.

Sikap proyek terhadap penggunaan ilegal atau tanpa izin berlaku untuk semua versi,
saluran distribusi, dan platform REA; setiap salinan tetap terikat pada lisensi
yang berlaku baginya.

REA ditujukan untuk penelitian, pendidikan, interoperabilitas, pelestarian
perangkat lunak, dan analisis perangkat lunak yang Anda miliki atau diizinkan
untuk Anda periksa, sesuai hukum.

## Lisensi

[MIT](../../LICENSE)

Kode yang ditulis oleh proyek REA dilisensikan di bawah MIT. Materi pihak ketiga tetap
memakai lisensi dan pemberitahuan hak ciptanya sendiri; lihat
[Pemberitahuan pihak ketiga](../../THIRD_PARTY_NOTICES.md) untuk daftar dependensi,
teks lisensi yang disertakan, dan ketentuan alat eksternal.

**Anda harus memperoleh alat komersial secara sah dan berhak menggunakannya**,
termasuk dekompiler IDA Pro / Hex-Rays, Hopper, dan JEB, sesuai lisensi yang
berlaku. REA tidak memberikan lisensi alat, kunci, atau hak aktivasi apa pun.
Versi uji coba dan demo tetap tunduk pada ketentuan vendor, termasuk batasan
pengguna, fitur, otomatisasi, dan berbagi keluaran. Salinan bajakan, kunci curian,
berbagi kunci tanpa izin, dan mengakali batasan lisensi tidak diizinkan. Panduan
ini tidak mengubah lisensi MIT maupun lisensi pihak ketiga.
