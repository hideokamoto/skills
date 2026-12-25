---
name: stripe-subscription-cancellation
description: >-
  Stripe Billing のサブスクリプション解約を設計・実装・レビューするときの判断を渡すスキル。
  いつ解約するか（即時・期間末・問い合わせによる手動）、返金や利用規約の扱い、解約後の後処理
  （データやリソースの削除、メール、CRM 連携）をどこで動かすかを決める。解約ボタンや解約 API、
  退会機能、解約予約の表示と取り消し、customer.subscription.deleted の Webhook、
  未払いや規約違反による強制解約、解約した顧客のデータが残る不具合を扱うときは、
  「解約設計」と言われていなくても必ず使う。Use when implementing, reviewing or debugging
  Stripe subscription cancellation: cancel buttons, cancel_at_period_end / cancel_at,
  refunds on cancel, post-cancellation cleanup, dunning-driven cancellation.
license: MIT
---

# Stripe サブスクリプションの解約設計

解約の API は 1 行で呼べる。揉めるのはその前後で、決めることは 2 つある。

- **いつ終わらせるか**: 返金の要求や不満がどれだけ来るかが決まる。
- **終わった後の処理をどこで動かすか**: 消し忘れが起きるかが決まる。

コードを書く前にこの 2 つを決める。返金の方針と規約の文言は事業者の判断なので、決まっていなければ仮の案で実装を進めたうえで、最後の報告に「決めてほしいこと」として必ず書く。黙って選ぶと、最初の苦情が来るまで誰も気づかない。

## 先に確かめること

- 解約の入口。アプリのボタン、Customer Portal、サポート担当の Dashboard 操作、未払いによる自動解約のうち、どれがあるか
- 従量課金の有無と、月額と年額のように請求間隔の違う料金が 1 契約に混ざっていないか
- 解約後に消す・止める・知らせるもの（DB、リソース、メール、CRM）と、それが今どこで動いているか

## いつ終わらせるか

| 方法 | 得るもの | 引き受けるもの |
|---|---|---|
| 期間末で解約 | 支払った分を使い切れるので、お金の相談や不満が起きにくい | 実際の解約が後日になるため、後処理に Webhook が要る |
| 即時解約 | 実装が単純。その場で終わる | 「満額払ったのにすぐ使えなくなった」という返金の要求や低評価 |
| 問い合わせによる手動解約 | 個別契約の顧客や、担当者の異動・退職でログインできない顧客に対応できる | アプリを通らない解約なので、後処理が漏れやすい |

指定が無ければ期間末を選ぶ。手動解約は他の 2 つと排他ではなく、B2B ではほぼ必ず後から必要になるので、最初から通る設計にしておく。

### 期間末で解約する

```ts
await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
```

月額と年額が混ざる契約では、これは最も早い期間末で解約する。最後まで提供するなら `cancel_at: 'max_period_end'` を使う。支払い失敗時に契約を一時停止する設定の場合も、期間末が前倒しになるので `cancel_at` で日時を固定する。

解約日までは予約を取り消せる。Customer Portal での予約は `cancel_at_period_end` が `false` のまま `cancel_at` だけに入ることがあるので、予約中かどうかは両方で判定する。`canceled` になった契約は戻せない。

### 即時解約する

```ts
await stripe.subscriptions.cancel(subscriptionId, {
  invoice_now: true, // 従量課金があるときだけ付ける。付けないと未請求の使用量は請求されずに捨てられる
});
```

`invoice_now` は、プラン変更などで残っている未請求の日割り分も最終の請求書に載せる。従量課金が無い契約では付けない。そのときは `prorate` も付けなければ、未請求の日割り分は消える。

使用量の扱いは公式の 2 ページで説明が食い違う（API リファレンスは `invoice_now` で請求、解約ガイドは日割りにしないと破棄）。最終の請求書に使用量が載ることを sandbox で確かめる。

次のどれを採るかを決めてから出す。3 つとも無い即時解約は未完成として扱う。

1. 差額を返金する
2. ポイントなどで補填する
3. 「即時に解約され、返金はしない」と、利用規約と申し込み・解約の画面に明記する

解約 API は返金しない。`prorate: true` が作るのは差額のクレジット（請求項目）で、カードには戻らない。返金するなら Refund API を呼ぶ。差額を顧客の残高にも積んだ場合は、二重に返さないよう、返金した分だけを残高から差し引く。公式の手順は残高を 0 に戻すと書いているが、解約と関係のない残高を持つ顧客では、その分まで消えてしまう。

## 後処理は Webhook に置く

データの削除、リソースの停止、メール、CRM 連携は `customer.subscription.deleted` で動かす。解約 API を呼ぶエンドポイントは、Stripe に解約を依頼して受付を返すだけにする。

理由は、どの入口から解約されても最後にこのイベントが届くから。エンドポイント側に後処理を書くと、Dashboard での手動解約、Customer Portal、未払いでの自動解約が素通りし、データが残る。

```ts
switch (event.type) {
  case 'customer.subscription.deleted':
    await runCancellationWorkflow(event.data.object.id); // 同じ契約で 2 回呼ばれても安全にする
    break;
}
```

- **予約と解約を取り違えない**: 期間末の解約を予約した時点で届くのは `customer.subscription.updated`。ここでは受付メールや画面表示だけにして、何も消さない。
- **契約し直した顧客を巻き込まない**: 解約した契約の ID だけを見て顧客を無料プランに戻すと、その後に始めた新しい契約の利用まで止まる。利用停止や共有データの削除を実行する直前に、同じ顧客に別の有効な契約が無いかを Stripe で確かめる。猶予を置いて削除する場合も、予約した時点ではなく削除の直前に確かめる。
- **手動でも動かせるようにする**: 後処理は契約 ID を渡せば動く 1 つの関数にし、管理用のコマンドや画面からも呼べるようにする。Webhook の失敗や、過去に漏れた顧客の後始末に使う。
- **元に戻せない削除は解約の理由で分ける**: 利用停止とプランの変更は、どの入口の解約でも必ず行う。ファイルの削除のように元に戻せない処理は、未払いでの自動解約でも即時に動かすのか、猶予を置くのかを「決めてほしいこと」に挙げる。カードの期限切れだけで全データを失う顧客が出るため。理由は `cancellation_details.reason`（`cancellation_requested` / `payment_failed` / `payment_disputed`）で分かる。

即時解約しか提供しない小さなアプリなら、API と同じ処理の中で後処理まで済ませるのが最も簡単ではある。それを選ぶときは、アプリの外で起きた解約では後処理が動かないことを伝える。

## 未払いと規約違反の強制解約

顧客が押す解約ボタンだけを考えて設計しない。強制解約は顧客の画面を通らないので、後処理が抜けやすい。

- **規約違反**: 事業者が Dashboard などで解約する。`customer.subscription.deleted` に後処理があれば、追加の実装は要らない。
- **未払い**: 再試行がすべて失敗した後の扱いは Stripe の設定（Billing > Revenue recovery > Retries）で決まる。コードからは読み取れないので、どれになっているかを確認する。

| 設定 | 届くイベント | 対応 |
|---|---|---|
| 解約する | `customer.subscription.deleted` | 上の後処理がそのまま動く |
| `unpaid` にする | `customer.subscription.updated` | 解約イベントは来ない。`status` を見て利用を止める |
| `past_due` のまま | 追加の解約イベントは無い | いつ止めるかを自分で決める |
| 一時停止する | `customer.subscription.paused` | 利用を止め、`customer.subscription.resumed` で戻す。一時停止できない契約は代わりに解約されるので、上の後処理も要る |

Stripe はイベントの順序を保証せず、遅延や再送もある。上の表のイベントはきっかけとして受け取り、利用を止めるか戻すかは、その時点で Stripe から取り直した契約の `status` で決める。取り直しから書き込みまでは同じ顧客について 1 件ずつ処理し、古い判定が後から上書きしないようにする。`resumed` の後に遅れて届いた `paused` で、支払い済みの顧客を止めないため。

解約すると、未払いの請求書の自動回収が止まる。止まる範囲は公式の 2 ページで食い違い、解約ガイドは解約した契約の請求書、API リファレンスは顧客の確定済みの請求書すべてと書いている。複数の契約を持つ顧客では、残る契約の請求書も確かめ、回収を続けるものは手動で再開する。

## 終える前に確かめる

- 解約の入口を 1 つずつたどり、どれも同じ後処理に着く。解約した顧客が有料プランのまま残らない
- 期間末の予約だけでデータが消えない
- 契約し直した顧客に古い解約の Webhook が届いても、新しい契約の利用が止まらない
- 即時解約なら、返金・補填・明記のどれを採るかが決まっているか、決めてほしいこととして報告に書いてある
- 未払いでの自動解約でデータをいつ消すかが決まっているか、報告に書いてある
- 未払い時の Stripe の設定を確認したか、確認が必要だと報告に書いてある

## 参照

引数や挙動は変わるので、実装時に公式を読む。Webhook の署名検証や Checkout など、解約以外の実装は Stripe 公式の `stripe-best-practices` スキルに任せる。

- https://docs.stripe.com/billing/subscriptions/cancel.md
- https://docs.stripe.com/api/subscriptions/cancel.md
- https://docs.stripe.com/billing/subscriptions/webhooks.md
- https://docs.stripe.com/webhooks.md
- https://docs.stripe.com/billing/revenue-recovery/smart-retries.md
- https://docs.stripe.com/billing/revenue-recovery/smart-retries/pause-on-payment-failure.md
- https://docs.stripe.com/billing/subscriptions/billing-mode/compare.md
