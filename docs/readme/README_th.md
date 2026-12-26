<div align="center">

<img src="../assets/rea-logo.png" alt="โลโก้ REA: Reverse Engineer Anything" width="200">

# REA: Reverse Engineer Anything

**เห็นฟีเจอร์ที่ชอบแล้วอยากรู้ว่าทำงานอย่างไร? เข้าใจได้ลึกถึงระดับไบนารี**

ถามเอเจนต์เขียนโค้ดของคุณเกี่ยวกับแอป เกม หรือเว็บไซต์ได้เลย REA ช่วยให้เอเจนต์มองเข้าไปข้างใน<br />
อธิบายว่าฟีเจอร์ทำงานอย่างไร แสดงหลักฐาน และสร้างเวอร์ชันของคุณเองสำหรับโปรเจกต์ของคุณ

[![ดาวบน GitHub](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![ยอดดาวน์โหลด npm รายเดือน](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![สัญญาอนุญาต MIT](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · [日本語](README_ja.md) · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · **ไทย** · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/th/get-started/"><img alt="เริ่มต้นใช้งาน" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="มาร่วมกับเราบน Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="ติดตาม REA บน X" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="เอเจนต์เขียนโค้ดของคุณถาม REA ว่า /usr/bin/true ทำอะไร REA เปิดโปรแกรมใน Hopper พบจุดเริ่มต้นที่ 0x100000368 และแสดงคำสั่งสองคำสั่ง คือ mov w0, #0x0 และ ret โปรแกรมรายงานว่าสำเร็จแล้วจบการทำงาน" width="1000" />

<sub>REA เปิดโปรแกรมจริงใน Hopper ให้เอเจนต์ คำตอบที่ได้มาพร้อมคำสั่งที่เป็นที่มาของคำตอบนั้น</sub>

</div>

## REA ทำอะไรได้

เห็นฟีเจอร์ในแอปที่อยากให้มีในผลิตภัณฑ์ของคุณเองหรือไม่? ขอให้เอเจนต์ของคุณ
ตรวจสอบด้วย REA เอเจนต์สามารถตรวจสอบแอปได้โดยไม่ต้องมีซอร์สโค้ด อธิบายว่าฟีเจอร์
ทำงานอย่างไร แสดงหลักฐาน และสร้างเวอร์ชันสำหรับโปรเจกต์ของคุณได้

REA เชื่อมเอเจนต์ของคุณกับเครื่องมือสำหรับตรวจสอบไบนารีเนทีฟ แอป JavaScript และ
Electron แอสเซมบลี .NET และเว็บไซต์ คุณใช้เครื่องมือเดียวกันนี้จากเทอร์มินัลได้ด้วย
การวิเคราะห์ทำงานบนคอมพิวเตอร์ของคุณ และทุกข้อสรุปมาพร้อมหลักฐานและข้อจำกัด
ที่อยู่เบื้องหลัง

## เริ่มต้นใช้งาน

**[ทำตามคู่มือการตั้งค่าที่ rea.tools](https://rea.tools/th/get-started/)**
คู่มือจะพาคุณทำทีละขั้นตอนสำหรับคอมพิวเตอร์และเอเจนต์ของคุณ และมีข้อความให้คัดลอก
ไปวาง เพื่อให้เอเจนต์ตั้งค่า REA ให้คุณ

ไม่เคยใช้เอเจนต์ AI มาก่อน? เริ่มจาก[คู่มือสำหรับมือใหม่](https://rea.tools/th/guides/new-to-ai-agents/) ไม่คุ้นกับคำนี้? อ่าน[วิศวกรรมย้อนกลับคืออะไร](https://rea.tools/th/guides/what-is-reverse-engineering/)

เมื่อติดตั้ง [Node.js](https://rea.tools/th/get-started/#install-node) แล้ว ให้รัน
คำสั่งนี้จากโฟลเดอร์ที่เชื่อถือได้ ซึ่งอยู่นอกโปรเจกต์ที่คุณจะวิเคราะห์:

```bash
npx rea-agents setup
```

เลือกเอเจนต์ของคุณ อนุมัติแผนการตั้งค่า แล้วเริ่มเอเจนต์ใหม่ ขั้นตอนตั้งค่าจะสำรอง
การตั้งค่าเดิมของคุณไว้ก่อน การวิเคราะห์เนทีฟใช้ Hopper, Ghidra, IDA หรือ Kuna ได้
หากคุณมีอยู่แล้ว และขั้นตอนตั้งค่าสามารถติดตั้ง Hopper ให้ได้หลังจากถามคุณก่อน
จากนั้นลอง[การตรวจสอบครั้งแรกของคุณ](https://rea.tools/th/first-investigation/)

หากต้องการอัปเดตในภายหลัง ให้รัน `npx rea-agents@latest setup` อีกครั้ง หรือขอให้
เอเจนต์อัปเดต REA ให้ ดาวน์โหลด REA จากรีโพซิทอรีนี้ [rea.tools](https://rea.tools/th/)
หรือ[แพ็กเกจ npm rea-agents](https://www.npmjs.com/package/rea-agents) เท่านั้น

ขั้นตอนตั้งค่าใช้ได้กับ[เอเจนต์ที่รองรับ](../getting-started/installation.md#supported-agents)
ส่วนเอเจนต์อื่นที่รองรับเซิร์ฟเวอร์ MCP บนเครื่องใช้
[การลงทะเบียนด้วยตนเอง](../getting-started/installation.md#mcp-registry) ได้
[คู่มือการติดตั้ง](../getting-started/installation.md) ยังครอบคลุมการอัปเดตและ
การแก้ไขปัญหาด้วย

## ตัวอย่างการใช้งาน

แต่ละตัวอย่างเริ่มจากคำถามเดียวที่ถามเอเจนต์ อ่านกรณีศึกษาเพื่อดูหลักฐานที่ REA
ส่งกลับมา และวิธีตรวจสอบผลลัพธ์

### เกมไดโนเสาร์: เปลี่ยนความเร็วของเกม

<a href="https://rea.tools/th/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="เกมไดโนเสาร์ที่สร้างใหม่ขณะกำลังกระโดด พร้อมแถบเลื่อนปรับความเร็ว ข้างคำตอบของเอเจนต์: ความเร็วเริ่มที่ 6 และเพิ่มขึ้น 0.001 ทุกครั้งที่อัปเดต ตราบใดที่ยังต่ำกว่า 13" width="800" /></a>

หากฎที่ทำให้เกมเร็วขึ้นเรื่อย ๆ แล้วสร้างเกมใหม่พร้อมแถบเลื่อนปรับความเร็ว
[เล่นเกมที่สร้างใหม่](https://rea.tools/th/examples/dino-lab/)

### Notion: ติดตามการคัดลอกจากหน้าเพจไปจนถึงคลิปบอร์ด

<a href="https://rea.tools/th/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="เส้นทางของการคัดลอกใน Notion จากหน้าเพจผ่าน preload และโปรเซสหลักไปยังคลิปบอร์ดของ Electron เชื่อมกันด้วยช่องทาง notion:clipboard:write" width="800" /></a>

ติดตามทีละขั้นว่าแอป Notion บนเดสก์ท็อปคัดลอกข้อความและ HTML อย่างไร พร้อมโค้ด
ในแต่ละขั้น [อ่านกรณีศึกษา](https://rea.tools/th/showcase/notion/)

### Aegis: สร้างรหัสเข้าสู่ระบบของแอป Android ขึ้นใหม่

<a href="https://rea.tools/th/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="เดโมที่แปลงเวลาบนนาฬิกาเป็นช่วง 30 วินาทีและรหัสหกหลัก ข้างคำตอบของเอเจนต์: แอปนำหมายเลขช่วงเวลามารวมกับคีย์ของบัญชี" width="800" /></a>

หาว่าแอปยืนยันตัวตน Aegis สร้างรหัสเข้าสู่ระบบหกหลักอย่างไร แล้วสร้างการคำนวณนั้น
ขึ้นใหม่พร้อมนาฬิกาที่คุณเลื่อนเวลาได้ [อ่านกรณีศึกษา](https://rea.tools/th/showcase/aegis/)

### DX-Ball: กู้คืนการแพนเสียงของเกม

<a href="https://rea.tools/th/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="การคำนวณแพนเสียงของ DX-Ball ตั้งแต่ฟังก์ชันที่ 0x00406400 ไปจนถึงโค้ด C ที่ดูแลต่อได้ ตรวจเทียบกับกรณีจากต้นฉบับ 3,205 กรณี" width="800" /></a>

กู้คืนว่าตำแหน่งของก้อนอิฐกำหนดทิศทางที่คุณได้ยินเสียงกระทบอย่างไร และตรวจโค้ด C
ที่สร้างใหม่เทียบกับต้นฉบับใน 3,205 กรณี
[อ่านกรณีศึกษา](https://rea.tools/th/showcase/dx-ball/) ·
[รีโพซิทอรีการสร้างขึ้นใหม่](https://github.com/N0zoM1z0/dx-ball)

### CTF: แก้โจทย์ตัวตรวจ flag

<a href="https://rea.tools/th/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="มาสก์หนึ่งของตัวตรวจ flag ที่เลือกตำแหน่งเดียว ข้างคำตอบของเอเจนต์: มาสก์ 26 ตัวให้สมการ 26 สมการ และเมื่อแก้สมการจะได้ flag" width="800" /></a>

หาการตรวจสอบในโจทย์ masked squares ของ DownUnderCTF เปลี่ยนให้เป็นสมการ แล้วยืนยัน
flag กับโปรแกรมต้นฉบับ [อ่านกรณีศึกษา](https://rea.tools/th/showcase/ctf/)

### TH04: กู้คืนวงแหวนกระสุนของเกม DOS

<a href="https://rea.tools/th/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="วงแหวนกระสุนสองวง วงละ 16 นัด วงหนึ่งอยู่กับที่และอีกวงเล็งไปที่ผู้เล่น ห่างกัน 16 หน่วยมุม" width="800" /></a>

หาว่าเกม PC-98 จัดระยะวงแหวนกระสุนและเล็งไปที่ผู้เล่นอย่างไร
[อ่านกรณีศึกษา](https://rea.tools/th/showcase/th04/) ·
[รีโพซิทอรีการสร้างขึ้นใหม่](https://github.com/N0zoM1z0/th04)

### ReaCut — ค้นหาการอ้างอิงแบบร่างโครงการ CapCut

ตรวจดูว่า CapCut Desktop 9.8.0 อ้างถึงไฟล์แบบร่างในเครื่องตรงไหน การตรวจสอบพบ
`draft_info.json` และ `draft_content.json` ในไลบรารีของตัวแก้ไข ส่วน ReaCut
บันทึกผลการตรวจสอบของ REA ไว้ในไลบรารีเอเจนต์ของแอป การสาธิตของ ReaCut
แสดงขั้นตอนการสร้างคำบรรยาย
[อ่านผลการตรวจสอบ](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[ดูการสาธิตการสร้างคำบรรยาย](https://reacut.app/#agent) ·
[คลังโค้ด ReaCut](https://github.com/Xiangyu-CAS/ReaCut)

[ดูกรณีศึกษาทั้งหมด](https://rea.tools/th/showcase/)

เคยใช้ REA กับอะไรที่น่าสนใจไหม? แบ่งปันผ่าน
[issue](https://github.com/morluto/rea/issues) หรือ
[pull request](https://github.com/morluto/rea/pulls) พร้อมบอกเป้าหมาย คำถามของคุณ
และสิ่งที่คุณค้นพบ

## REA ทำงานอย่างไร

1. **คุณถาม**เอเจนต์เกี่ยวกับแอป เกม หรือเว็บไซต์บนคอมพิวเตอร์ของคุณ
2. **REA มองเข้าไปข้างใน**ให้เอเจนต์ ด้วยเครื่องมืออย่าง Hopper, Ghidra หรือ IDA
   และค้นหาโค้ดที่อยู่เบื้องหลังฟีเจอร์
3. **เอเจนต์อ่านหลักฐาน** ได้แก่ โค้ด ตำแหน่งที่โค้ดถูกใช้ และสิ่งที่ยังไม่รู้
   เอเจนต์ถาม REA ต่อได้
4. **เอเจนต์นำสิ่งที่ได้เรียนรู้ไปใช้** เพื่ออธิบายฟีเจอร์ หรือสร้างและทดสอบเวอร์ชัน
   สำหรับโปรเจกต์ของคุณ

เอเจนต์เชื่อมต่อกับ REA ผ่าน MCP และเครื่องมือบรรทัดคำสั่งก็ทำขั้นตอนเดียวกัน

<a id="current-status"></a>

## สิ่งที่วิเคราะห์ได้

REA รองรับไบนารีเนทีฟ แอป JavaScript และ Electron เว็บไซต์ แอสเซมบลี .NET
แอป Android เฟิร์มแวร์ รวมถึงกิจกรรมขณะทำงานและกิจกรรมเครือข่ายที่บันทึกไว้ ดู
[เป้าหมายที่รองรับและข้อกำหนด](../reference/supported-targets.md) และ
[คู่มือ](https://rea.tools/th/guides/)

เอเจนต์ยังดูภายในโปรแกรมขณะที่โปรแกรมกำลังทำงานได้ด้วย เช่น
อ่านหน่วยความจำของโปรแกรม โดยใช้ Frida หรือใช้ GDB หรือ Rizin บน Linux

<a id="choosing-a-deep-analysis-provider"></a>

สำหรับการดีคอมไพล์เนทีฟ ให้เลือกเครื่องมือวิเคราะห์ที่รองรับรูปแบบไฟล์เป้าหมายและ
ระบบปฏิบัติการของคุณ ดู
[การเลือกเครื่องมือวิเคราะห์เชิงลึก](../reference/supported-targets.md#choosing-a-deep-analysis-provider) ใช้ Ghidra หรือ IDA อยู่แล้ว? ดู[ใช้ Ghidra หรือ IDA กับเอเจนต์ AI](https://rea.tools/th/guides/ghidra-ida-ai-agent/)

## มีอะไรให้อีก

- **เครื่องมือบรรทัดคำสั่ง** รันการวิเคราะห์แบบเดียวกันจากเทอร์มินัล เช่น
  `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json`
  ดู[คู่มือ CLI และ Evidence](../getting-started/cli.md)
- **สภาพแวดล้อมฝึกซ้อมสำหรับเอเจนต์** สร้างสำเนาในเครื่องของเซสชันเว็บที่บันทึกไว้
  หรือแอปเดสก์ท็อป Linux เพื่อให้เอเจนต์ฝึกทำงานและตรวจผลลัพธ์ของตัวเองได้ ดู
  [สร้างสภาพแวดล้อม RL](https://rea.tools/th/guides/rl-environments/)

## มีคำถาม?

สงสัยว่าต้องมี Hopper ไหม แอปของคุณจะถูกอัปโหลดหรือเปล่า หรือควรทำอย่างไรเมื่อ
มีบางอย่างผิดพลาด? [คำถามที่พบบ่อย](https://rea.tools/th/faq/) มีคำตอบ และคุณถาม
ได้เสมอบน [Discord](https://discord.gg/GkcryMnJDM)

## เอกสาร

เริ่มจาก[คู่มือพร้อมตัวอย่าง](https://rea.tools/th/guides/)บนเว็บไซต์ สำหรับตัวเลือก
ข้อกำหนดเบื้องต้น และสัญญาผลลัพธ์ที่แน่นอน:

- [การติดตั้งและตั้งค่า](../getting-started/installation.md): การลงทะเบียนเอเจนต์ การตั้งค่าผู้ให้บริการ การอัปเดต และการถอนการติดตั้ง
- [ความพร้อมใช้งานและการแก้ไขปัญหา](../getting-started/installation.md#check-readiness-for-your-task): ตรวจวินิจฉัยเอเจนต์หรือเอนจินวิเคราะห์หนึ่งตัว
- [CLI และ Evidence](../getting-started/cli.md): คำสั่ง การเลือกผู้ให้บริการ สแนปช็อต การนำเข้า/ส่งออก และรหัสการสิ้นสุด
- [สัญญา MCP](../reference/mcp-contracts.md) และ[พรอมป์ต์สำหรับเอเจนต์](../getting-started/mcp-prompts.md): ผลลัพธ์เครื่องมือ เซสชัน และการตรวจสอบตามคำแนะนำ
- [แค็ตตาล็อกเครื่องมือ](../reference/mcp-contracts.md#generated-catalog): รายการเครื่องมือ ผู้ให้บริการ และคำสั่ง CLI ที่สร้างขึ้นโดยอัตโนมัติ

รายงานช่องโหว่ด้านความปลอดภัยตาม [SECURITY.md](../../SECURITY.md)

## ชุมชน

- **[Discord](https://discord.gg/GkcryMnJDM)**: ถามคำถามและแบ่งปันสิ่งที่คุณกำลังตรวจสอบ
- **[X (@reatools)](https://x.com/reatools)**: รุ่นใหม่และตัวอย่างการใช้งานใหม่
- **[GitHub issues](https://github.com/morluto/rea/issues)**: รายงานบั๊ก หรือขอฟีเจอร์หรือรูปแบบไฟล์ใหม่

## การมีส่วนร่วม

เรายินดีรับความช่วยเหลือในการพัฒนา REA! [เปิด issue](https://github.com/morluto/rea/issues)
เพื่อรายงานบั๊กหรือเสนอฟีเจอร์ หรือ[ส่ง pull request](https://github.com/morluto/rea/pulls)
เพื่อปรับปรุงโค้ดหรือเอกสาร ดู [CONTRIBUTING.md](../../CONTRIBUTING.md) สำหรับการตั้งค่า
สภาพแวดล้อมพัฒนาและการตรวจสอบ และดู[คู่มือการทดสอบ](../development/testing.md)
สำหรับแนวทางการตรวจยืนยัน

ขอบคุณทุกคนที่ใช้ REA รายงานบั๊ก ทดสอบบิลด์ และร่วมส่งการแก้ไข

<a href="https://rea.tools/th/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="ผู้ร่วมพัฒนา REA" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="ประวัติดาว GitHub ของ REA" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## ข้อสงวนสิทธิ์

ดูแนวทางการใช้งานอย่างรับผิดชอบใน [DISCLAIMER.md](../../DISCLAIMER.md)

จุดยืนของโครงการต่อการใช้งานที่ผิดกฎหมายหรือไม่ได้รับอนุญาตครอบคลุม REA ทุกรุ่น
ทุกช่องทางการเผยแพร่ และทุกแพลตฟอร์ม โดยแต่ละสำเนายังคงอยู่ภายใต้สัญญาอนุญาต
ที่ใช้บังคับกับสำเนานั้น

REA มีไว้สำหรับการวิจัย การศึกษา การทำงานร่วมกัน การอนุรักษ์ซอฟต์แวร์ และการวิเคราะห์
ซอฟต์แวร์ที่คุณเป็นเจ้าของหรือได้รับอนุญาตให้ตรวจสอบ โดยปฏิบัติตามกฎหมาย

## สัญญาอนุญาต

[MIT](../../LICENSE)

โค้ดที่ REA เขียนขึ้นใช้สัญญาอนุญาต MIT เนื้อหาของบุคคลที่สามยังคงใช้สัญญาอนุญาต
และประกาศลิขสิทธิ์ของตนเอง ดู[ประกาศเกี่ยวกับบุคคลที่สาม](../../THIRD_PARTY_NOTICES.md)
สำหรับรายการส่วนประกอบที่ใช้ ข้อความสัญญาอนุญาตที่เก็บรักษาไว้ และเงื่อนไขของ
เครื่องมือภายนอก

**คุณต้องได้รับเครื่องมือเชิงพาณิชย์มาอย่างถูกกฎหมายและได้รับอนุญาตให้ใช้งาน**
รวมถึง IDA Pro / ตัวดีคอมไพล์ Hex-Rays, Hopper และ JEB ตามสัญญาอนุญาตที่ใช้บังคับ
REA ไม่ได้ให้สัญญาอนุญาต คีย์ หรือสิทธิ์การเปิดใช้งานเครื่องมือใด ๆ รุ่นทดลองและ
รุ่นสาธิตยังคงอยู่ภายใต้เงื่อนไขของผู้จำหน่าย รวมถึงข้อจำกัดด้านผู้ใช้ ฟีเจอร์
การทำงานอัตโนมัติ และการแบ่งปันผลลัพธ์ ไม่อนุญาตให้ใช้สำเนาที่ถูกแคร็ก คีย์ที่ถูกขโมย
การแบ่งปันคีย์โดยไม่ได้รับอนุญาต หรือการหลีกเลี่ยงข้อจำกัดของสัญญาอนุญาต
แนวทางนี้ไม่ได้แก้ไขสัญญาอนุญาต MIT หรือสัญญาอนุญาตของบุคคลที่สาม
