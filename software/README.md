# ソフトウェア

電話帳を読み書きする道具が 2 つある。どちらも、電話機の「電話帳転送」の相手の電話機の役をパソコンが演じる。
通信の中身は `../spec/protocol.md` に書いた。

| 道具 | 場所 | 向いている使い方 |
|---|---|---|
| ブラウザのアプリ | `web/` | 表で見て直す。インストールが要らない |
| コマンドライン（Python） | `um7700pb/` | バックアップを定期的に取る、CSV をほかの道具で作る |

ケーブルの作り方とつなぎ方は `../spec/hardware.md` にある。

## 書き込む前に

- 書き込みは、電話機の電話帳を**まるごと上書き**する。1 件だけ足す操作はない。
- 書き込む前に、必ずその電話機から読み出して、バックアップ（生の行のファイル）を保存しておく。
- 組織の備品の電話機は、管理者の許可を得てから使う。

## ブラウザのアプリ（`web/`）

Chrome の Web Serial を使う（macOS の Chrome で確かめた。Safari と Firefox は Web Serial に対応していない）。
Web Serial は https か localhost のページでしか動かないので、ファイルを直接開かずに、手元で簡単なサーバーを立てて開く。

```sh
cd software/web
python3 -m http.server 8765 --bind 127.0.0.1
# ブラウザで http://127.0.0.1:8765/ を開く
```

1. 「接続」を押して、変換器を選ぶ。
2. 「電話機から読み出す」を押してから、電話機で電話帳転送の「送信」を選ぶ。
3. 表で直す。CSV の保存と読み込み、バックアップの保存もできる。「行を追加」で行を足し、「すべて削除」で表を空にできる（電話機の電話帳は、書き込むまで変わらない）。
4. 電話機で電話帳転送の「受信」を選んでから、「電話機に書き込む」を押す。電話機の画面に「◯件受信完了」と出れば終わり。

電話帳はブラウザの中だけで扱い、どこにも送らない。ページを閉じると表の中身は消える。

`web/serial-test.html` は、変換器と 122500 baud でつながるかを確かめるだけの試験のページである。

## コマンドライン（`um7700pb/`）

Python 3 と pyserial が要る（Python 3.14 で確かめた）。

```sh
cd software
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

# 読み出し: CSV と、生の行のファイル（バックアップ。書き込みにも使う）を保存する
.venv/bin/python -m um7700pb read --port /dev/cu.usbserial-XXXX --out phonebook.csv

# 生の行のファイルから CSV を作り直す（電話機は要らない）
.venv/bin/python -m um7700pb decode phonebook.um7700.txt --out phonebook-decoded.csv

# 書き込み: CSV の電話帳を送る（電話機の電話帳はまるごと置き換わる。先に read でバックアップを取ること）
.venv/bin/python -m um7700pb write --port /dev/cu.usbserial-XXXX --csv phonebook.csv --yes

# 設定の区画（DT04）を、読み出した生の行のファイルから写して書き込む（--settings を省くと既定の値で作る）
.venv/bin/python -m um7700pb write --port /dev/cu.usbserial-XXXX --csv phonebook.csv \
    --settings phonebook.um7700.txt --yes

# バックアップをそのまま書き戻す
.venv/bin/python -m um7700pb write-raw phonebook.um7700.txt --port /dev/cu.usbserial-XXXX --yes
```

`write` と `write-raw` は `--yes` を付けないと送らない。`--dry-run <ファイル>` を付けると、送る行をファイルに書くだけで、何も送らない。

CSV は、メーカーの電話帳編集ツール（Windows）と同じ形式にした。形はそのツールの取扱説明書の例のとおりで、メーカーのツールで実際に開けるかは確かめていない。

```
FLAG,メモリ No,名前,カナ,グループ No,電話番号 1,電話番号 2,電話番号 3,
1,0,ダミー太郎,ﾀﾞﾐｰ ﾀﾛｳ,1,10001,,,
1,2,試験,ｼｹﾝ,3,0120*#,1P2,,
```

- 書き出しは Shift_JIS、改行は CRLF。各行の FLAG は 1、メモリ No は 0 埋めしない、行末にカンマを付ける。
- 読み込みは Shift_JIS と UTF-8 のどちらでもよい。FLAG が 1 でない行は読み飛ばす。
- 引用符を使わない形式なので、名前・カナに半角のカンマ・引用符・改行があると書き出さずに止める（説明書には、半角のカンマがあるとツールがその件を読み捨てるとある）。
- Shift_JIS なので、Google スプレッドシートに直接読み込むと文字化けする。

書き込む前に、各件を次のとおり確かめる。上限は実機で確かめた。グループと番号の規則は、そのツールの取扱説明書に従った（実機では試していない）。

- グループ No.（0〜9）と、電話番号が 1 個以上あること
- 電話番号は 0〜9・`*`・`#`・`P`（ポーズ）で 24 桁まで。`P` は先頭に置けず、1 つの番号に 1 個まで

## テスト

テストのデータはすべてダミーである。

```sh
cd software
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest tests
node --test web/tests/web.test.mjs   # Node 26 で確かめた。Python と同じ行を作るかの照合に python3 を呼ぶ（環境変数 PYTHON で変えられる）
```
