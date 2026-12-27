# karakuri-google-extra-plugin

[karakuri](https://github.com/KarakuriAgent/karakuri) で、Google 公式の MCP にない機能を足す外部プラグインです。今あるのは Gmail の添付の保存だけです。メールの検索や下書きは公式の MCP を使い、このプラグインは足りないところだけを受け持ちます。

| 道具 | 内容 | 既定 |
|---|---|---|
| `save_attachments` | 受信メールの添付ファイルを、使った Bot の作業フォルダに保存してパスを返します | 許可 |

## 入れ方

1. Google Cloud のプロジェクトで **Gmail API** を有効にします。クライアントは、公式の Gmail MCP に使っているものをそのまま使えます（戻り先の URL も同じ `<karakuri の URL>/oauth/callback`）
2. 設定の「プラグイン」で、このリポジトリの Git URL を入れて導入します
3. 「プラグイン設定」で、クライアント ID・シークレットを入れます
4. 設定の「道具」で「Gmail の補助」をアカウントごとに追加し、ログインします
5. Bot の編集画面で、使う道具を選びます

## 決まり

- 使う権限は読み取り（`gmail.readonly`）だけです。設定と違うアカウントでログインすると失敗します
- 保存先は、使った Bot の作業フォルダの `mail-attachments` です。作業フォルダのない Bot では `~/karakuri-work/<Bot の ID>` を使います。ファイル名は `受信日_メールの id_元の名前` になり、上書きはしません。同じ添付をもう一度保存しても増えません
- 別の Bot に読ませるときは、その Bot の「コマンドの設定」の読めるフォルダに、保存した Bot の `mail-attachments` を足します
- 添付は差出人が送ってきたファイルです。中身の安全は確かめません

## 開発

```sh
npm install
npm run typecheck
npm test
```

karakuri のリポジトリが隣（`../karakuri`）にある前提です。
