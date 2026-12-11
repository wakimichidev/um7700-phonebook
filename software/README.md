# ソフトウェア

電話帳を読み書きするツールが 2 つあります。どちらも、電話機の「電話帳転送」の相手の電話機の役をパソコンが務めます。
通信の中身は `../spec/protocol.md` に書いています。

| ツール | 場所 | 向いている使い方 |
|---|---|---|
| ブラウザのアプリ | `web/` | 表で見ながら直す。インストールは要りません |
| コマンドライン（Python） | `um7700pb/` | 定期的にバックアップを取る、CSV をほかのツールで作る |

ケーブルの作り方とつなぎ方は `../spec/hardware.md` にあります。

## 書き込む前に

- 書き込むと、電話機の電話帳は**まるごと上書き**されます。1 件だけ足す操作はありません。
- 書き込む前に、必ずその電話機から読み出して、バックアップ（生の行のファイル）を保存してください。
- 組織の備品の電話機は、管理者の許可を得てから使ってください。

## ブラウザのアプリ（`web/`）

公開版は **https://wakimichidev.github.io/um7700-phonebook/software/web/** で開けます。

通信には Web Serial を使います。パソコンの Chrome・Microsoft Edge など、Web Serial に対応したブラウザで開いてください（動作は macOS の Chrome で確認しました。Safari と Firefox は Web Serial に対応していません）。

手元で動かすときは、Web Serial が https か localhost のページでしか動かないため、ファイルを直接開かずに、簡単なサーバーを立てて開いてください。

```sh
cd software/web
python3 -m http.server 8765 --bind 127.0.0.1
# ブラウザで http://127.0.0.1:8765/ を開く
```

1. 「接続」を押して、変換器を選びます。
2. 「電話機から読み出す」を押してから、電話機で電話帳転送の「送信」を選びます。
3. 表で直します。CSV の保存と読み込み、バックアップの保存もできます。「行を追加」で行を足し、「すべて削除」で表を空にできます（電話機の電話帳は、書き込むまで変わりません）。
   - 「並び順」で、No. の小さい順と大きい順を選べます。「行を追加」で足した行は、No. を直すまで表の先頭に出ます。
   - 読みの欄に全角カナやひらがなを入れると、欄から離れたときに半角カナに直します（「だみー」→「ﾀﾞﾐｰ」）。
4. 電話機で電話帳転送の「受信」を選んでから、「電話機に書き込む」を押します。電話機の画面に「◯件受信完了」と出れば完了です。

電話帳はブラウザの中だけで扱い、どこにも送信しません。ページを閉じると表の中身は消えます。

`web/serial-test.html` は、変換器と 122500 baud でつながるかを確かめるだけの試験用のページです。

## コマンドライン（`um7700pb/`）

Python 3 と pyserial が必要です（Python 3.14 で確認しました）。

```sh
cd software
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

# 読み出し: CSV と、生の行のファイル（バックアップ。書き込みにも使えます）を保存します
.venv/bin/python -m um7700pb read --port /dev/cu.usbserial-XXXX --out phonebook.csv

# 生の行のファイルから CSV を作り直します（電話機は要りません）
.venv/bin/python -m um7700pb decode phonebook.um7700.txt --out phonebook-decoded.csv

# 書き込み: CSV の電話帳を送ります（電話機の電話帳はまるごと置き換わります。先に read でバックアップを取ってください）
.venv/bin/python -m um7700pb write --port /dev/cu.usbserial-XXXX --csv phonebook.csv --yes

# 設定の区画（DT04）を、読み出した生の行のファイルから写して書き込みます（--settings を省くと既定の値で作ります）
.venv/bin/python -m um7700pb write --port /dev/cu.usbserial-XXXX --csv phonebook.csv \
    --settings phonebook.um7700.txt --yes

# バックアップをそのまま書き戻します
.venv/bin/python -m um7700pb write-raw phonebook.um7700.txt --port /dev/cu.usbserial-XXXX --yes
```

`write` と `write-raw` は、`--yes` を付けないと送信しません。`--dry-run <ファイル>` を付けると、送る行をファイルに書き出すだけで、何も送信しません。

## CSV の形式

CSV は、メーカーの電話帳編集ツール（Windows）と同じ形式にしています。形はそのツールの取扱説明書の例に合わせました。メーカーのツールで実際に開けるかは確かめていません。

```
FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,
1,0,ダミー太郎,ﾀﾞﾐｰ ﾀﾛｳ,1,10001,,,
1,2,試験,ｼｹﾝ,3,0120*#,1P2,,
```

- 書き出すときは、Shift_JIS・改行 CRLF で、各行の FLAG を 1、メモリ No を 0 埋めせず、行末にカンマを付けます。
- 読み込みは、Shift_JIS と UTF-8 のどちらにも対応しています。FLAG が 1 でない行は読み飛ばします。
- 引用符を使わない形式なので、名前・カナに半角のカンマ・引用符・改行があると、書き出さずに止めます（取扱説明書にも、半角のカンマがあるとツールがその件を読み捨てると書かれています）。
- Shift_JIS のため、Google スプレッドシートに直接読み込むと文字化けします。

## 書き込む前の検査

書き込む前に、各件を次のとおり検査します。上限は実機で確かめました。グループと番号の規則は、メーカーのツールの取扱説明書に従っています（実機では試していません）。

- グループ No.（0〜9）と、電話番号が 1 個以上あること
- 電話番号は 0〜9・`*`・`#`・`P`（ポーズ）で 24 桁まで。`P` は先頭に置けず、1 つの番号に 1 個まで

## テスト

テストのデータは、すべてダミーです。

```sh
cd software
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest tests
node --test web/tests/web.test.mjs   # Node 26 で確認。Python と同じ行を作るかの照合に python3 を呼びます（環境変数 PYTHON で変えられます）
```
