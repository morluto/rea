<div align="center">

<img src="../assets/rea-logo.png" alt="REA：あらゆるものをリバースエンジニアリング ロゴ" width="200">

# REA：あらゆるものをリバースエンジニアリング

**気に入った機能を見つけたら、その仕組みをバイナリのレベルまで理解する。**

アプリやゲーム、ウェブサイトについて、コーディングエージェントに聞いてみましょう。REA を使うとエージェントが中身を調べ、<br />
機能の仕組みを説明し、根拠を示したうえで、あなたのプロジェクト向けに同じような機能を作れます。

[![GitHub stars](https://img.shields.io/github/stars/morluto/rea?style=flat-square&logo=github)](https://github.com/morluto/rea/stargazers)
[![Monthly npm downloads](https://img.shields.io/npm/dm/rea-agents?style=flat-square&label=npm%20downloads)](https://www.npmjs.com/package/rea-agents)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](../../LICENSE)
[![skills.sh](https://skills.sh/b/morluto/rea?style=flat-square)](https://skills.sh/morluto/rea/reverse-engineer-anything)

<sub>[English](../../README.md) · [简体中文](README_zh.md) · [繁體中文](README_zh-TW.md) · **日本語** · [한국어](README_ko.md) · [Türkçe](README_tr.md) · [Русский](README_ru.md) · [Tiếng Việt](README_vi.md) · [ไทย](README_th.md) · [Deutsch](README_de.md) · [Español](README_es.md) · [Français](README_fr.md) · [Українська](README_uk.md) · [Polski](README_pl.md) · [Português (Brasil)](README_pt-BR.md) · [العربية](README_ar.md) · [فارسی](README_fa.md) · [Bahasa Indonesia](README_id.md) · [Italiano](README_it.md) · [Ελληνικά](README_el.md) · [മലയാളം](README_ml.md) · [Roman Urdu](README_ur-Latn.md) · [Română](README_ro.md) · [Български](README_bg.md) · [हिन्दी](README_hi.md) · [Nederlands](README_nl.md) · [বাংলা](README_bn.md)</sub>

<a href="https://rea.tools/ja/get-started/"><img alt="はじめる" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="https://discord.gg/GkcryMnJDM"><img alt="Discord に参加する" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a> <a href="https://x.com/intent/follow?screen_name=reatools"><img alt="X で REA をフォロー" src="https://img.shields.io/badge/Follow%20us%20on%20X-000000?style=for-the-badge&logo=x&logoColor=white" height="40"></a>

<br />

<img src="../assets/readme/hero.jpg" alt="コーディングエージェントが REA に /usr/bin/true が何をするのかを尋ねます。REA は Hopper でそれを開き、0x100000368 にあるエントリポイントを見つけて、mov w0, #0x0 と ret の 2 つの命令を示します。プログラムは成功を返して終了します。" width="1000" />

<sub>REA がエージェントのために実際のプログラムを Hopper で開いているところ。答えには、その根拠となる命令が添えられています。</sub>

</div>

## REA でできること

アプリで見かけた機能を、自分の製品にも取り入れたいと思ったことはありませんか？エージェントに REA で調べてもらいましょう。ソースコードがなくてもアプリを調べ、機能の仕組みを説明し、根拠を示したうえで、あなたのプロジェクト向けに同じような機能を作れます。

REA はエージェントを分析ツールにつなぎ、ネイティブバイナリ、JavaScript や Electron のアプリ、.NET アセンブリ、ウェブサイトを調べられるようにします。同じツールをターミナルからも使えます。分析はあなたのコンピューター上で行われ、結果には各結論を裏付ける根拠と制限事項が含まれます。

## はじめる

**[rea.tools のセットアップガイドに沿って進める](https://rea.tools/ja/get-started/)**。お使いのコンピューターとエージェントに合わせて手順を一つずつ案内し、貼り付けるだけでエージェントが REA をセットアップしてくれるプロンプトも用意しています。

AI エージェントを使ったことがない方は、[初心者向けガイド](https://rea.tools/ja/guides/new-to-ai-agents/)から始めましょう。リバースエンジニアリングという言葉がはじめての方は、[リバースエンジニアリングとは？](https://rea.tools/ja/guides/what-is-reverse-engineering/)をどうぞ。

[Node.js](https://rea.tools/ja/get-started/#install-node) をインストールしたら、分析したいプロジェクトの外にある信頼できるフォルダーで次のコマンドを実行します。

```bash
npx rea-agents setup
```

エージェントを選び、セットアップの内容を承認してから、エージェントを再起動してください。セットアップは最初に既存の設定をバックアップします。ネイティブ分析には、お持ちの Hopper、Ghidra、IDA、Kuna を使えます。確認のうえで、セットアップが Hopper をインストールすることもできます。準備ができたら、[はじめての調査](https://rea.tools/ja/first-investigation/)を試してみましょう。

あとで更新するときは、もう一度 `npx rea-agents@latest setup` を実行するか、エージェントに REA の更新を頼んでください。REA は、このリポジトリ、[rea.tools](https://rea.tools/ja/)、[rea-agents npm パッケージ](https://www.npmjs.com/package/rea-agents)からのみ入手してください。

セットアップは[対応しているエージェント](../getting-started/installation.md#supported-agents)で使えます。ローカルの MCP サーバーに対応したほかのエージェントでは[手動で登録](../getting-started/installation.md#mcp-registry)できます。更新やトラブルシューティングについては[インストールガイド](../getting-started/installation.md)を参照してください。

## 事例

どの事例も、エージェントへのひとつの質問から始まります。事例を読むと、REA がどんな根拠を返し、結果をどのように確かめたかがわかります。

### 恐竜ゲーム：走る速さを変える

<a href="https://rea.tools/ja/examples/dino-lab/"><img src="../assets/readme/dino.jpg" alt="速度スライダー付きで作り直した恐竜ゲームがジャンプしている画面と、エージェントの答え：速度は 6 から始まり、13 未満のあいだ、更新ごとに 0.001 ずつ上がる。" width="800" /></a>

ゲームが速くなっていくルールを見つけ、速度スライダー付きで作り直します。
[作り直したゲームで遊ぶ](https://rea.tools/ja/examples/dino-lab/)

### Notion：コピーをページからクリップボードまで追う

<a href="https://rea.tools/ja/showcase/notion/"><img src="../assets/readme/notion.jpg" alt="Notion のコピー操作の流れ。ページから preload とメインプロセスを経て Electron のクリップボードに届き、notion:clipboard:write チャネルでつながっている。" width="800" /></a>

Notion のデスクトップアプリがテキストと HTML をどのようにコピーするのかを、各段階のコードとともに一歩ずつたどります。[事例を読む](https://rea.tools/ja/showcase/notion/)

### Aegis：Android アプリのログインコードを作り直す

<a href="https://rea.tools/ja/showcase/aegis/"><img src="../assets/readme/aegis.jpg" alt="時計の時刻を 30 秒ごとの区切りと 6 桁のコードに変換するデモと、エージェントの答え：アプリは区切りの番号とアカウントの鍵を組み合わせて計算している。" width="800" /></a>

Aegis 認証アプリが 6 桁のログインコードをどう作っているのかを突き止め、時計を動かせる形でその計算を作り直します。[事例を読む](https://rea.tools/ja/showcase/aegis/)

### DX-Ball：ゲームの音の左右の振り分けを取り戻す

<a href="https://rea.tools/ja/showcase/dx-ball/"><img src="../assets/readme/dx-ball.jpg" alt="DX-Ball の音の左右の振り分け計算。0x00406400 にある関数から、元の 3,205 ケースと照合済みの保守できる C コードまで。" width="800" /></a>

ブロックの位置によって、当たった音がどこから聞こえるかが決まる仕組みを取り戻し、作り直した C コードを 3,205 ケースで元のプログラムと照合します。
[事例を読む](https://rea.tools/ja/showcase/dx-ball/) ·
[再構築リポジトリ](https://github.com/N0zoM1z0/dx-ball)

### CTF：フラグチェッカーを解く

<a href="https://rea.tools/ja/showcase/ctf/"><img src="../assets/readme/ctf.jpg" alt="フラグチェッカーのマスクのひとつが 1 か所だけを選んでいる様子と、エージェントの答え：26 個のマスクから 26 本の方程式が得られ、それを解くとフラグになる。" width="800" /></a>

DownUnderCTF の masked squares 問題にあるチェックを見つけて方程式にし、元のプログラムでフラグを確認します。
[事例を読む](https://rea.tools/ja/showcase/ctf/)

### TH04：DOS ゲームの弾の輪を取り戻す

<a href="https://rea.tools/ja/showcase/th04/"><img src="../assets/readme/th04.jpg" alt="16 発の弾でできた 2 つの輪。ひとつは向きが固定され、もうひとつはプレイヤーを狙っていて、弾は 16 角度単位ずつ離れている。" width="800" /></a>

PC-98 のゲームが弾の輪をどう並べ、プレイヤーに向けて狙うのかを突き止めます。
[事例を読む](https://rea.tools/ja/showcase/th04/) ·
[再構築リポジトリ](https://github.com/N0zoM1z0/th04)

### ReaCut — CapCut のプロジェクト下書きへの参照を探す

CapCut Desktop 9.8.0 がローカルの下書きファイルを参照する箇所を調べます。調査ではエディターのライブラリから `draft_info.json` と
`draft_content.json` が見つかりました。ReaCut は REA の調査結果をアプリ内のエージェントライブラリに記録しています。デモでは、ReaCut
で字幕を作成する流れを確認できます。
[調査結果を読む](https://github.com/Xiangyu-CAS/ReaCut/blob/main/docs/research/CAPCUT_DESKTOP_9_8.md) ·
[字幕作成のデモを見る](https://reacut.app/#agent) ·
[ReaCut のリポジトリ](https://github.com/Xiangyu-CAS/ReaCut)

[すべての事例を見る](https://rea.tools/ja/showcase/)

REA で面白いものを調べましたか？対象、あなたの質問、わかったことを添えて、[issue](https://github.com/morluto/rea/issues) や [pull request](https://github.com/morluto/rea/pulls) で共有してください。

## REA の仕組み

1. **あなたが質問する**：コンピューター上のアプリ、ゲーム、ウェブサイトについてエージェントに聞きます。
2. **REA が中身を調べる**：Hopper、Ghidra、IDA などのツールを使ってエージェントの代わりに調べ、機能を支えるコードを見つけます。
3. **エージェントが根拠を読む**：コード、それが使われている場所、まだわかっていないことを確認します。REA に追加で質問することもできます。
4. **エージェントが学んだことを活かす**：機能を説明したり、あなたのプロジェクト向けに同じような機能を作ってテストしたりします。

エージェントは MCP を通じて REA につながり、コマンドラインツールも同じ手順を実行します。

<a id="current-status"></a>

## 分析できる対象

REA は、ネイティブバイナリ、JavaScript や Electron のアプリ、ウェブサイト、.NET アセンブリ、Android アプリ、ファームウェア、記録した実行時やネットワークの動きを扱えます。[対応する対象と要件](../reference/supported-targets.md)と[ガイド](https://rea.tools/ja/guides/)を参照してください。

エージェントは、実行中のプログラムの中を見ることもできます。たとえば Frida、または Linux の GDB や Rizin を使って、そのメモリを読み取れます。

<a id="choosing-a-deep-analysis-provider"></a>

ネイティブのデコンパイルには、対象の形式とホスト OS に対応したプロバイダーを選んでください。[詳細分析プロバイダーの選び方](../reference/supported-targets.md#choosing-a-deep-analysis-provider)を参照してください。すでに Ghidra や IDA を使っている方は、[AI エージェントで Ghidra や IDA を使う](https://rea.tools/ja/guides/ghidra-ida-ai-agent/)を参照してください。

## そのほかの機能

- **コマンドラインツール。** 同じ分析をターミナルから実行できます。たとえば `npx -y rea-agents@latest analyze-javascript-application /path/to/app --json` のように使います。[CLI と Evidence のガイド](../getting-started/cli.md)を参照してください。
- **エージェントの練習環境。** 記録したウェブセッションや Linux デスクトップアプリのローカルコピーを作り、エージェントがタスクを練習して結果を確かめられるようにします。[RL 環境を構築する](https://rea.tools/ja/guides/rl-environments/)を参照してください。

## 質問

Hopper は必要なのか、アプリがアップロードされるのか、うまくいかないときはどうすればよいのか、気になりますか？[よくある質問](https://rea.tools/ja/faq/)に答えがあります。[Discord](https://discord.gg/GkcryMnJDM) でもいつでも気軽に質問してください。

## ドキュメント

まずはウェブサイトの[実践ガイド](https://rea.tools/ja/guides/)を参照してください。正確なオプション、前提条件、結果の契約については、以下を参照してください。

- [インストールとセットアップ](../getting-started/installation.md)：エージェントの登録、プロバイダーの設定、更新、アンインストール。
- [準備状況の確認とトラブルシューティング](../getting-started/installation.md#check-readiness-for-your-task)：特定のエージェントや分析エンジンを診断。
- [CLI と Evidence](../getting-started/cli.md)：コマンド、プロバイダーの選択、スナップショット、インポート／エクスポート、終了ステータス。
- [MCP 契約](../reference/mcp-contracts.md)と[エージェント向けプロンプト](../getting-started/mcp-prompts.md)：ツールの結果、セッション、ガイド付き調査。
- [ツールカタログ](../reference/mcp-contracts.md#generated-catalog)：自動生成されるツール、プロバイダー、CLI コマンドの一覧。

脆弱性の報告は [SECURITY.md](../../SECURITY.md) に従ってください。

## コミュニティ

- **[Discord](https://discord.gg/GkcryMnJDM)**：質問したり、調べているものを共有したりできます。
- **[X (@reatools)](https://x.com/reatools)**：リリース情報と新しい事例。
- **[GitHub issues](https://github.com/morluto/rea/issues)**：バグの報告や、機能・ファイル形式のリクエスト。

## 貢献する

REA への貢献を歓迎します！[issue を作成](https://github.com/morluto/rea/issues)してバグや機能の提案を報告したり、[pull request を送信](https://github.com/morluto/rea/pulls)してコードやドキュメントを改善したりできます。開発環境とチェックは [CONTRIBUTING.md](../../CONTRIBUTING.md)、検証レーンは[テストガイド](../development/testing.md)を参照してください。

REA を使い、バグを報告し、ビルドをテストし、修正に貢献してくださるすべての方に感謝します。

<a href="https://rea.tools/ja/contributors/">
  <img src="../../website/public/contributors/avatars.png" alt="REA のコントリビューター" />
</a>

<a href="https://www.star-history.com/?repos=morluto%2Frea&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date&amp;theme=dark&amp;legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
    <img alt="REA の GitHub スター履歴" src="https://api.star-history.com/chart?repos=morluto/rea&amp;type=date" />
  </picture>
</a>

## 免責事項

責任ある利用については [DISCLAIMER.md](../../DISCLAIMER.md) を参照してください。

違法または無許可の利用に関するプロジェクトの立場は、REA のすべてのバージョン、配布チャネル、およびプラットフォームに適用されます。各コピーには、それぞれに適用されるライセンスが引き続き適用されます。

REA は、法令に従った研究、教育、相互運用性の確保、ソフトウェアの保存、および所有するソフトウェアや調査を許可されたソフトウェアの解析を目的としています。

## ライセンス

[MIT](../../LICENSE)

REA が作成したコードは MIT ライセンスの下で提供されます。サードパーティの素材には、それぞれのライセンスと著作権表示が引き続き適用されます。依存関係の一覧、保存されたライセンス本文、および外部ツールの利用条件については、[サードパーティ通知](../../THIRD_PARTY_NOTICES.md)を参照してください。

**IDA Pro / Hex-Rays デコンパイラ、Hopper、JEB を含む商用ツールは、適用されるライセンスに従って合法的に入手し、使用する権限を得ている必要があります。** REA はツールのライセンス、キー、またはアクティベーションの権利を一切付与しません。試用版やデモ版も、ユーザー、機能、自動化、および出力の共有に関する制限を含め、ベンダーの利用条件に従います。クラックされたコピー、盗まれたキー、無許可のキー共有、およびライセンス制限の回避は認められていません。このガイダンスは、MIT ライセンスやサードパーティのライセンスを変更するものではありません。
