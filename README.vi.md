<p align="center"><img src="docs/images/icon.svg" width="96" alt="VixTab"></p>

<h1 align="center">VixTab</h1>

<p align="center"><b>Chạy nhiều phiên Claude Code song song trên cùng một repo: mỗi phiếu một tab VS Code mới có nhãn riêng,
gộp mã không xung đột, phiên điều phối giữ ngữ cảnh của chính nó luôn nhỏ.</b></p>

<p align="center"><a href="README.md">English</a> · Tiếng Việt</p>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.svg"><img src="docs/images/hero.svg" alt="Một tab điều phối, mỗi phiếu một tab mới ở cột riêng" width="100%"></picture>

## VixTab giải quyết việc gì

Một phiên Claude Code làm việc lâu sẽ chậm dần và tốn dần: mỗi lượt phải đọc lại toàn bộ ngữ cảnh ngày càng dài, tới lúc bị nén
thì mất chi tiết. Tự tay chia việc cho nhiều phiên thì mất công và dễ hỏng: hai phiên sửa cùng một tệp, đẩy đè lên nhau, bỏ quên
máy chủ dev, còn người dùng phải chép lời nhắn qua lại giữa các tab.

VixTab biến một tab Claude Code thành **phiên điều phối**. Phiên này chia mục tiêu thành các phiếu tự đủ, **mở cho mỗi phiếu một
tab mới** ở cột riêng, giao việc bằng một dòng, nằm chờ tới khi có sự kiện, rồi đóng tab khi phiếu xong. Mỗi phiếu làm trong
worktree git riêng; các phiếu xong được kiểm thử chung 1 lần rồi vào nhánh `main` trong 1 lần đẩy.

## Chức năng

- **Điều phối tự động, tiết kiệm ngữ cảnh.** Phiên điều phối không tự làm phiếu. Mỗi phiếu chạy trên một phiên mới, ngữ cảnh nhỏ,
  xong thì đóng. Phiên điều phối chỉ đọc kết quả một dòng và chờ bằng tiến trình nền, nên không tốn token khi không có việc.
- **Mỗi phiếu một tab, mỗi cửa sổ một renderer.** Nhãn tab gồm tiền tố của dự án và mã phiếu (`VE-T-001` với thư mục
  `Vixtab-extension`), nên tab của 2 dự án không bao giờ trùng tên và VixTab không đóng nhầm tab của dự án khác. Tiền tố mặc
  định là chữ cái đầu các từ trong tên thư mục (hoặc 3 chữ cái đầu nếu tên chỉ có 1 từ), đổi được bằng `sessionPrefix` trong
  `vixtab.config.json`. Tab mở không giật focus. Cửa sổ của phiên điều phối
  được dùng trước, tới 6 tab Claude (3 cột, sau đó xếp chồng vào cột cuối). Chỉ khi đầy mới xếp chồng sang **cửa sổ phiếu** (cửa
  sổ VS Code riêng, tối đa 6 tab Claude; chỉ mở cửa sổ mới khi các cửa sổ phiếu đang có đều đầy). Con số 6 đổi được trong
  *Settings ▸ VixTab: Max Tabs Per Window*. Mỗi lần mở tab, VixTab đếm lại số tab Claude mà từng cửa sổ đang có ngay lúc đó,
  nên tab vừa đóng nhường chỗ ngay và không bao giờ mở thêm vào cửa sổ đã đầy. Lý do là mọi tab của một cửa sổ chạy
  chung một luồng renderer (đo trên máy 44 luồng: 14 cột cùng hiện làm luồng đó 102 % một lõi, mọi phiên đơ). Cửa sổ phiếu tự
  đóng khi hết tab. Mở tab không gọi model nên không tốn token, và không phải bấm cho phép tin cậy thư mục khi thư mục đang mở
  trong VS Code. Phiếu đơn giản có thể chạy trên mô hình rẻ hơn (`vixtab ticket new … --model sonnet`) cho riêng tab đó; mô hình
  mặc định của bạn được giữ nguyên.
- **Song song không xung đột.** Khoá nguyên tử, mỗi phiếu một worktree và một nhánh. Trạng thái ✅ DONE chỉ được ghi sau khi mã
  đã lên `main`. Test đỏ không bao giờ vào `main`. Phiếu giữ được mã và nhánh do hệ thống khác đặt (`ticket new … --id
  JOB-12`, `ticket claim JOB-12 --branch job/abc-12 --from origin/dev`).
- **Phiên bàn giao phiếu rồi kết thúc.** `vixtab ticket hand-over <mã phiếu>` cần Answer đã ghi và worktree sạch. Lệnh chạy kiểm
  thử nhanh, ghi lại commit rồi trả về ngay: `T-012 is handed over (4f1c9a2b77), NOT on main yet`. Kiểm thử nhanh chỉ gồm các
  tệp test mà thay đổi của phiếu chạm tới qua import hoặc qua phụ thuộc đã ghi nhận; bước không có `files` (ví dụ kiểm tra kiểu)
  chạy cùng khi các tệp đó cần nó (`after`), hoặc khi thời gian của nó không dài hơn các tệp đó. Thời gian này lấy theo lượt gần
  nhất trong chính worktree của phiếu; bước chưa từng xanh ở đó thì lấy số dài nhất trong các lượt gần đây và lượt gần nhất ở 1
  worktree mới. Kiểm thử nhanh chạy trong worktree của phiếu, nên những gì được dựng chiếm dung lượng đĩa ở đó, tính cho từng phiếu
  bàn giao cùng lúc. Khi phiếu đã lên `main`, VixTab tự đánh dấu ✅ DONE và xoá worktree, không cần `ticket done`. `vixtab ticket
  merge <mã phiếu>` làm như vậy và chờ kết quả: mã thoát 0 nghĩa là phiếu đã lên `main`. Bảng phiếu đời cũ nằm trên `main` chỉ dùng được `ticket merge`.
- **Mỗi lô phiếu kiểm thử 1 lần.** Mỗi dự án có 1 tiến trình nền là **chương trình gộp** (merge worker), do lệnh bàn giao khởi
  chạy và tự kết thúc khi hết việc. Chương trình này đặt mọi phiếu đã bàn giao lên `main` mới nhất theo thứ tự đến, chạy phần
  kiểm thử cần chạy, đẩy tất cả trong 1 lần. Phiếu bàn giao trong lúc đang kiểm thử vào lô kế tiếp: 5 phiếu xong trong 1 lượt chạy
  cần lượt đó và 1 lượt nữa, không cần 5 lượt. Phiếu bàn giao với cờ hoặc lệnh kiểm thử khác nhau không kiểm thử chung.
- **Test đỏ chỉ trả lại phiếu gây lỗi, các phiếu khác đi tiếp.** Riêng các tệp đỏ được chạy lại: đầu tiên với cả lô, sau đó với
  1/2 số phiếu, cứ chia đôi như vậy tới khi biết phiếu nào làm đỏ. Tệp xanh khi chạy riêng thì đúng lượt đã đỏ được chạy lại 1 lần
  (cùng tệp, cùng phần, cùng thứ tự): xanh thì là test chập chờn, cả lô đi tiếp; vẫn đỏ thì VixTab tìm phiếu bằng cả lượt đó, và
  phiếu bị trả lại kèm câu `red only together with other files of its run: <các tệp>, green alone`. Mỗi lượt chạy để xét test đỏ đều chạy
  tới hết, dù trong lượt có tệp đỏ sẵn của `main`. Tệp chưa chạy xong trong 1 lượt thì ở lượt đó không tính là đỏ, cũng không tính là xanh. Lượt đó được
  giữ lại cùng các phiếu có trong lượt: mỗi lần bàn giao sau của 1 trong các phiếu này chạy lượt đó trước tiên và xét lại từ đầu,
  tới khi phiếu lên `main`. Tệp đỏ cả khi chạy riêng che mất lỗi mà phiếu khác gây cho nó. Không lượt merge nào chờ việc này: khi 1
  phiếu có trong lượt đó đã lên `main`, lượt kiểm chứng `main` chạy lại lượt đó 1 lần ở chế độ nền và nêu tên phiếu nếu đỏ;
  đặt `"verify": false` thì không có bước này. Tệp chỉ đỏ vì quá thời gian khi máy quá tải không được hỏi lại. Lượt đỏ không nêu được tệp nào
  (`merge.final`, lệnh kiểm thử không có tệp test) và lượt không chạy hết (quá thời gian, hết bộ nhớ, tiến trình kiểm thử bị dừng) không nói
  gì về riêng 1 phiếu: từng phiếu của lô được kiểm thử trong worktree của chính nó. Lượt được giữ lại mà trên `main` cũng
  không chạy hết thì không phải lỗi của phiếu nào, trừ phiếu đã từng bị trả lại vì chính lượt đó: chỉ khi lượt đó chạy hết và
  xanh thì phiếu mới được qua. Nếu lượt đó không còn chạy hết trên `main` thì phải sửa `main` trước. Test đỏ giống hệt trên
  đúng commit của `main` mà lô đang dựa vào không chặn phiếu nào. Bước không có `files` (như build)
  cũng không chặn phiếu nào khi `main` đã đỏ ở đó trên cùng đầu vào, tức là phiếu không đổi tệp nào trong `inputs` của bước,
  của các bước mà nó dựa vào, và tệp khoá phụ thuộc: kết quả ghi `step build is red on main at <commit> on the same inputs — not
  by this ticket`. Phần dựa vào bước đó vẫn chạy: xanh được tính là xanh; đỏ chỉ tính cho phiếu có đổi thứ mà phần đó dùng. Các
  trường hợp còn lại tính cho phiếu, kể cả khi `main` cũng đỏ ở đó: phiếu đổi tệp mà build đọc, bước không có `inputs`, tệp
  test không kết thúc khi chạy riêng, nhiều tệp chung 1 lượt đỏ mà không có `{report}`. Phiếu bị trả lại kèm câu `main was red in step build at
  <commit>`.
- **Phiếu bị trả lại** có trạng thái `⏳ RETURNED` trên bảng phiếu, kèm lý do, các test đỏ và nhật ký. Sự kiện `failed` báo cho
  chương trình khác, `vixtab wait` in `returned T-012 tests-failed <nhật ký>`, VS Code hiện thông báo; `vixtab status`,
  `ticket list`, `doctor` nêu phiếu này. Phiên của phiếu sửa rồi bàn giao lại. Phiên headless tự chạy tiếp với lý do làm lời
  nhắc, nhưng chỉ 1 lần cho cùng các test đỏ; sau đó phiên điều phối quyết định.
- **Xung đột.** Phiếu xung đột với `main` được trả lại kèm danh sách tệp và commit gây xung đột (`ticket merge`: mã thoát 4,
  worktree dừng giữa chừng rebase để gỡ). Phiếu chỉ xung đột với phiếu đứng trước trong lô thì chờ lô kế tiếp.
- **Thứ được kiểm thử là thứ được đẩy.** Commit được đẩy chính là commit đã kiểm thử. Kiểm thử chạy ngoài mọi khoá; khoá
  `merge-main` chỉ được giữ lúc đẩy. `main` đổi trong lúc kiểm thử thì lô được dựng lại trên `main` mới, và phần kiểm thử mà
  thay đổi đó làm cần chạy lại sẽ chạy trong khoá. 1 lượt chỉ được tính là xanh khi mọi test phải chạy đều có kết quả xanh.
- **Không mất việc.** Lệnh bàn giao từ chối (mã thoát 2) khi worktree có thay đổi chưa commit hoặc tệp chưa theo dõi mà git không
  bỏ qua, và liệt kê các tệp đó. Mỗi lần bàn giao là 1 tệp trong `<home>/handover/`, commit được ghim trong git: chương trình gộp
  bị dừng thì lệnh `ticket merge`, `hand-over`, `ticket list`, `status` hay `wait` kế tiếp khởi chạy lại, kiểm tra lần đẩy
  cuối đã tới nơi chưa rồi làm tiếp. Commit thêm sau khi bàn giao không nằm trong lần gộp đó, tệp chưa commit không bao giờ bị
  xoá: phiếu được gộp đúng như lúc bàn giao, rồi trả lại và nêu phần còn trong worktree. Tệp bị git bỏ qua mà commit khác có
  tệp cùng tên (phiếu đưa `local.cfg` ra khỏi git, hoặc `main` vừa thêm tệp đó) không bị ghi đè: lần gộp dừng trước khi chạm vào
  worktree và nêu tên tệp. `ticket claim --takeover` và `ticket release` lấy lại được phiếu chưa đẩy.
- **Điều kiện để kiểm thử nhiều phiếu chung 1 lượt.** Mọi dự án, không cần cấu hình: có 2 phiếu cùng chờ với cùng phần kiểm
  thử là đủ. Lô chạy trong `<home>/wt-merge`, 1 bản checkout sạch; lượt xanh ở đó là đủ chứng minh: lô được đẩy, và từ đó,
  hoặc khi lượt kiểm chứng `main` đã đạt, phiếu đơn lẻ cũng được kiểm thử ở đó (trước đó thì trong worktree của chính nó).
  Lượt đỏ ở đó không chứng minh gì về phiếu, vì bản checkout thiếu thứ mà git bỏ qua (ví dụ `local.env` trong worktree của
  phiếu). Bước tiếp theo phụ thuộc vào phần bị đỏ:
  - **Lệnh không nêu tệp test** (lệnh `test` thông thường, bước không có `files`, lệnh sau `--`, `merge.final`) hoặc lượt chạy quá thời
    gian: từng phiếu của lô được kiểm thử trong worktree của chính nó, lần lượt; chỉ lượt đó quyết định phiếu được gộp hay bị trả lại.
  - **Tệp test do `tests` trong cấu hình nêu tên** được chạy lại từng tệp, nên trong 1 lô chỉ phiếu làm hỏng bị trả lại.
    Các tệp cùng 1 lệnh mà kết quả không nêu tên test (không có `{report}`) thì đỏ cùng nhau: lệnh đó được chạy lại nguyên vẹn, trên
    `main` cũng vậy. Tệp đỏ cả khi
    không có phiếu nào được chạy thêm trên `main` trong worktree của 1 phiếu: đỏ ở đó thì không chặn phiếu nào; xanh ở đó thì do bản
    checkout, không phiếu nào bị trả lại. Phiếu có test chỉ xanh trong worktree của chính nó bị trả lại kèm lý do đó và các tệp mà bản
    checkout thiếu: commit các tệp đó, hoặc để `setup` tạo ra. Bước không có `files` được xử lý như vậy sau khi lượt kiểm chứng
    `main` đã đạt.
  - **`setup`** được chạy thêm trên `main`, rồi chạy lại với lô. Đỏ trên `main`: không phiếu nào bị trả lại, các phiếu được kiểm thử trong
    worktree của chính nó. Xanh trên `main` và lại đỏ với lô: phiếu làm `setup` lỗi bị trả lại, các phiếu khác đi tiếp.

  Khi không phiếu nào giải thích được lượt đỏ (mọi phiếu của lô đều xanh trong worktree của mình, hoặc `setup` lỗi cả trên `main`), từng
  phiếu được kiểm thử trong worktree của chính nó trong 1 khoảng thời gian. `vixtab status` và `vixtab doctor` nêu trong 1 dòng: phần bị
  đỏ, các dòng cuối, thứ bản checkout thiếu, thời điểm bắt đầu và lần thử kế tiếp. Lần thử kế tiếp cách lần trước đúng bằng
  thời gian đã đỏ tới lúc đó, tối thiểu bằng 1 lượt chạy: test chập chờn chỉ gây 1 khoảng dừng ngắn, bản checkout không dùng được
  thì được thử thưa dần. VixTab thử lại ngay khi có thay đổi có thể làm nó chạy được: `setup`, lệnh hay các bước kiểm thử,
  `merge.final`, cấu hình khi chạy, tệp khoá phụ thuộc, tệp mà các lệnh đó nêu tên, test bị đỏ, thứ còn thiếu; và thêm 1 lần sau khi
  lượt kiểm chứng `main` đạt. 1 lượt xanh ở đó kết thúc khoảng dừng.

  Phần kiểm thử không nêu tệp và không bao giờ được kiểm chứng (lệnh `test` thông thường khi không có `merge.select`, lệnh sau
  `--`, lệnh `merge.select.docs`) chỉ dùng bản checkout sạch khi nhanh hơn: VixTab đo 1 lượt ở đó (tính cả `setup`) và 1 lượt
  trong worktree riêng của phiếu, rồi chọn cách tốn ít thời gian hơn cho số phiếu đang chờ. Cách chậm hơn được đo lại thưa
  dần.

  `setup` chạy lại trong `wt-merge` mỗi khi tệp của commit khác lần `setup` xanh gần nhất, nên `setup` phải chạy lại được
  trong cùng thư mục và nhanh khi có ít thay đổi (như lệnh cài gói). `setup` đỏ trên phần lần trước để lại được chạy thêm 1
  lần từ thư mục trống trước khi tính là đỏ, và lần sau bắt đầu ngay từ thư mục trống. Tệp do git quản lý mà `setup` hoặc hook của git sửa được
  trả về đúng commit, kết quả nêu tên tệp.

  Phần kiểm thử của dự án, mỗi lệnh sau `--` và lệnh `merge.select.docs` được xét riêng; các lệnh khác nhau không bao giờ chung 1
  lượt chạy. `"merge": { "gateWorktree": true }` khẳng định toàn bộ kiểm thử xanh trong bản checkout sạch: mọi phiếu được kiểm thử
  ở đó ngay từ phiếu đầu tiên; lô đỏ mà không nêu được tệp nào được chia đôi ở đó tới khi còn 1 phiếu, phiếu này bị trả lại. `false`:
  không bao giờ kiểm thử ở đó.
- **Bản dựng luôn ấm.** Thư mục dựng như `target/` của Rust gắn với đường dẫn worktree. `wt-merge` có đường dẫn cố định và
  mỗi lô chỉ ghi lại các tệp khác nhau, nên bản dựng ở đó là dựng tăng dần. Trước mỗi lượt, worktree này được dọn, trừ
  `merge.gateKeep` (mặc định `["target", "node_modules"]`); `setup` của dự án chạy ở lần dùng đầu và khi lệnh setup hoặc 1
  tệp khoá phụ thuộc (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `Cargo.lock`, `go.sum`, …) đổi, và chạy lại mỗi khi
  bước dọn đã xoá thứ mà nó tạo ra. `setup` bắt đầu từ những gì lượt xanh gần nhất để lại, hoặc từ đầu: sau 1 lượt lỗi hoặc bị dừng,
  cả thứ trong `gateKeep` cũng được dọn, vì 1 thư mục cài dở trông giống thư mục đã cài đủ. Nên đưa thứ tạo lâu (`.venv`) vào
  `gateKeep` để không phải setup lại mỗi lượt. Worktree của phiếu được tạo theo đúng cách đó, từ commit và `setup`: thứ mà
  kiểm thử cần ngoài các tệp trong git phải do `setup` tạo ra để cả 2 nơi đều có. Test tự bỏ qua khi thiếu tệp sẽ xanh ở đó
  mà không kiểm tra gì. `vixtab worktree list` và `vixtab doctor` hiện worktree này; `vixtab worktree prune` không bao giờ
  xoá nó.
- **Biến môi trường của lệnh kiểm thử.** `VIXTAB_PHASE` (`pre`, hoặc `locked` khi chạy trong khoá), `VIXTAB_BASE` (commit `main`
  đang dựa trên), `VIXTAB_TESTED` (commit đã xanh trước đó, khi `main` đổi), `VIXTAB_TRAIN` (mã các phiếu của lô có nhiều phiếu,
  mỗi dòng 1 mã), `VIXTAB_WORKTREE` và `VIXTAB_CHANGED_FILES` (tệp liệt kê các tệp thay đổi so với `VIXTAB_BASE`, mỗi dòng 1
  tệp, gồm cả tệp bị xoá và đổi tên), để cổng kiểm thử của dự án bỏ qua phần không bị chạm tới.
- **Mỗi lần merge chỉ kiểm thử phần thay đổi cần** (`"merge": { "select": { … } }`; không có `select` thì như cũ). Mỗi tệp
  thay đổi xét theo quy tắc đầu tiên khớp: khớp `full` (cấu hình gốc, lockfile, công cụ dùng chung) → chạy toàn bộ lệnh kiểm
  thử, `Cargo.toml` và `Cargo.lock` của thư mục workspace cũng vậy; khớp 1 mẫu trong `owners` → các gói ghi cho mẫu đó (thư
  mục dùng chung nằm ngoài các gói mà kiểm thử của gói đọc tới); nằm trong 1 gói của `workspace` → gói đó, kể cả khi khớp
  `ignore` (`packages/a/README.md` tính cho gói `a`); khớp `ignore` → bỏ qua; còn lại (trong thư mục workspace nhưng không
  thuộc gói nào, hoặc không quy tắc nào biết) → chạy toàn bộ. Gói của thư mục `workspace` gồm gói của workspace bun, npm, pnpm
  (`workspaces` trong `package.json`, dạng danh sách hoặc `{ "packages": […] }`, hoặc `packages:` trong `pnpm-workspace.yaml`)
  và crate của workspace Cargo (`[workspace] members` trong `Cargo.toml`, mẫu glob, trừ `exclude`; tên lấy từ `[package]
  name`), lấy cả 2 khi thư mục có cả 2 (trùng tên thì chạy toàn bộ). Có 1 tệp `full` thì chạy toàn bộ; nếu không, các gói tìm
  được và mọi gói phụ thuộc vào chúng, bắc cầu, là gói bị ảnh hưởng: với gói JS qua `dependencies`, `devDependencies`,
  `peerDependencies`, `optionalDependencies`; với crate qua phụ thuộc đường dẫn (`path = "…"` trong `[dependencies]`,
  `[dev-dependencies]`, `[build-dependencies]` và dạng `[target.'…']`, `workspace = true` qua `[workspace.dependencies]` của
  gốc, hoặc phụ thuộc mà `[patch]` của gốc trỏ tới 1 crate). Chạy lệnh `affected` với `{packages}` thay bằng tên các gói (đã
  đặt trong nháy theo shell) và `{packages:<tiền tố>}` thay bằng từng tên đứng sau `<tiền tố>` và 1 dấu cách (`cargo test
  {packages:-p}` → `cargo test -p a -p b`), hoặc lệnh kiểm thử khi không đặt `affected`; nếu chỉ có tệp bỏ qua thì chạy lệnh
  `docs`, hoặc không kiểm thử. Lệnh kiểm thử nhận `VIXTAB_SELECTION` (`full`, `affected`, `docs`) và với `affected` thêm
  `VIXTAB_AFFECTED_PACKAGES`, `VIXTAB_AFFECTED_DIRS` (tên gói và thư mục tương đối, mỗi dòng 1 mục); không có `select` thì 3
  biến này bị xoá khỏi môi trường. Trước mỗi lượt chạy có 1 dòng nói chạy gì và vì sao (`tests: affected 3/45 packages (a, b,
  c) from 7 changed files`, `tests: skipped, docs only (4 files)`, `tests: full (bun.lock changed)`); dòng thời gian
  (`tests-pre 2m10s (affected 3/45)`) và sự kiện `merged`, `failed` (`selection`) cũng ghi điều này. Không tính được lựa chọn
  (không đọc được tệp workspace, `package.json` hoặc `Cargo.toml` hỏng, `owners` ghi tên không phải gói) thì chạy toàn bộ và
  nói lý do: lỗi không bao giờ làm kiểm thử ít đi. Với 1 lô, thay đổi của mọi phiếu trong lô đều được tính. Trong lúc kiểm thử
  mà `main` chỉ đổi ở tệp bỏ qua thì không kiểm thử lại; ngược lại chạy phần mà thay đổi của lô và của `main` cùng cần. Phần
  mà merge bỏ qua được chạy trên `main` ở chế độ nền sau đó (xem mục "Kiểm chứng `main` ở chế độ nền" bên dưới). `ticket merge
  --full` chạy toàn bộ cho 1 lần merge; `vixtab gate --full` chạy toàn bộ trên `main` trong worktree tạm và ghi lại khi xanh;
  `vixtab gate --explain [<mã phiếu>]` in cách tính từng tệp và lệnh sẽ chạy mà không chạy gì, để chỉnh các mẫu.
- **Kiểm thử treo không giữ chân phiếu khác.** Mỗi lượt kiểm thử bị dừng sau `merge.testTimeout` (mặc định `30m`; nhận `45m`,
  `2h`, `900s`, số giây, `0` = không giới hạn; `VIXTAB_MERGE_TEST_TIMEOUT`, `--test-timeout <thời lượng>`), cùng mọi tiến trình
  nó đã mở (`taskkill /T /F` trên Windows; nơi khác: cả nhóm tiến trình, SIGTERM rồi SIGKILL sau 5 giây). Kết quả: `Tests timed
  out after 30m; test/a.test.ts did not end — NOT pushed to main.`, `ticket merge` thoát với mã 124. Khi dùng `tests`, thông báo nêu các tệp
  chưa chạy xong, trong đó có tệp bị treo. Cuối mỗi lần merge có 1 dòng thời gian từng bước, ví dụ
  `merge timings: wait-batch 40s, wait-slot 1m10s, tests-pre 12m04s (31/212 run), push 4s, total 14m02s`: `wait-batch` từ lúc
  bàn giao tới lúc lô bắt đầu, `tests-pre` là kiểm thử ngoài khoá, `tests-locked` là kiểm thử lại sau khi `main` đổi,
  `tests-find` là việc tìm phiếu làm đỏ. Sự kiện `merged`, `failed` ghi cùng các số này, tính bằng giây (`timings`).
- **Test quá thời gian khi máy bận được chạy lại 1 lần, không che giấu** (`merge.retry`, bật sẵn). Lượt kiểm thử đỏ chỉ vì
  test chạy quá giới hạn thời gian của chính nó trong lúc máy tải cao (CPU trung bình ≥ `merge.retry.minCpu`, mặc định 80 %,
  hoặc chạy lâu gấp 1,5 lần thường lệ) thì chạy lại riêng các tệp có test quá giờ, 1 lần (cần `files` và `{report}`; nếu
  kết quả in ra không có số test lỗi đọc được, hoặc bun báo lỗi nằm ngoài test, thì chạy lại mọi tệp của lượt đó; lệnh
  chạy cả cây chỉ được chạy lại khi đặt `merge.retry.whole`). Lỗi kiểm tra, tiến trình sập hay lượt bị `merge.testTimeout`
  dừng vẫn đỏ ngay. Mỗi lần chạy lại đều hiện rõ: dòng trước và sau, dòng thời gian (`retry 1m05s: 2 files`), pha
  `tests-retry`, trường `retried` của sự kiện `merged`, `failed`. Tệp chỉ đạt khi chạy lại không được ghi xanh vào bộ đệm
  kiểm thử; mỗi test được chạy lại ghi 1 dòng vào `<home>/flaky.jsonl` (`vixtab flaky`), và `vixtab doctor` cảnh báo test
  phải chạy lại từ 3 lần trong 7 ngày. `vixtab test` dùng cùng quy tắc.
- **Tệp hoặc bước đỏ trên đúng đầu vào đã từng xanh thì mất bản ghi xanh**, dù lượt chạy đến từ đâu (`--no-cache`, merge, lần
  kiểm `main`): lượt sau chạy lại nó, không bỏ qua. Lệnh chạy nhiều tệp mà không nêu tên test thì mọi tệp của lệnh đó mất bản
  ghi. Tệp hoặc bước đỏ khi không có tệp khác chạy cùng được ghi vào `vixtab flaky`, 1 lần cho cùng đầu vào. Tiến trình tự sập,
  hoặc test quá giờ cả khi chạy lại, cũng tính là đỏ. Lượt bị dừng, hết giờ, hết bộ nhớ, bị ngắt từ ngoài, chỉ quá giờ 1 lần khi
  máy bận, hoặc chạy sau bước dựng đang đỏ thì không làm mất bản ghi nào; test chỉ đỏ trong worktree của lần kiểm `main` cũng
  vậy. 2 lượt chạy cùng lúc trên cùng đầu vào, 1 xanh và 1 đỏ: tính theo lượt đỏ.
- **Merge không làm quá tải máy.** Mỗi lượt kiểm thử của merge (cả `ticket finish`) chờ 1 ô nặng của máy, dùng chung với `vixtab
  heavy` và mọi dự án khác, không giữ khoá nào trong lúc chờ, rồi giữ ô tới khi lượt kiểm thử kết thúc (đạt, đỏ hay quá giờ). Khi
  phải chờ, lệnh in 1 dòng nêu lý do (hết ô, RAM, CPU); phiếu bàn giao trong lúc lô còn chờ ô được đi cùng lô. Kiểm thử chạy ở mức
  ưu tiên CPU thấp, mặc định không giới hạn bộ nhớ (cổng kiểm thử đã đạt trước đây không được đỏ vì giới hạn mới); `"merge": {
  "mem": "8G" }` đặt giới hạn theo cơ chế của `heavy.cap`. Lượt kiểm thử chạm trần này rồi kết thúc mà không có báo cáo thì không
  tính là test đỏ: phiếu được trả lại với lý do `out-of-memory`. Lượt gặp ổ đĩa đầy cũng không tính là đỏ, các phiếu giữ nguyên chỗ
  (xem mục **Chỗ trống trên ổ đĩa**). `--no-heavy`, `"merge": { "heavy": false }` hoặc
  `VIXTAB_MERGE_HEAVY=0` cho chạy ngay. Dự án khai `heavy.cpus` thì lượt kiểm thử nhận số CPU được cấp qua biến
  `VIXTAB_HEAVY_CPUS`. Không bọc `ticket merge` trong `vixtab heavy`; `vixtab heavy` hay merge chạy bên trong 1 lượt đang giữ ô
  (biến `VIXTAB_HEAVY_SLOT` ghi tên ô) không lấy thêm ô thứ 2 và giữ nguyên `VIXTAB_HEAVY_CPUS` của lượt đó.
- **Lỗi mạng được báo rõ.** Fetch và push được thử lại 3 lần (sau 1, 2, 4 giây) khi không tới được remote; vẫn lỗi thì `ticket
  merge` in lệnh git và thông báo của git, thoát với mã 75 (trước bản 1.1.0 là 9); phiếu đã bàn giao vẫn còn và được gộp khi remote trả lời. `ticket
  done` từ chối (mã thoát 2) khi nhánh của phiếu còn commit chưa có trên `main`, thoát với mã 75 khi không fetch được `main`;
  `done --force` vẫn đánh dấu xong, không đẩy, giữ lại nhánh.
- **Bảng phiếu riêng trên máy.** Phiếu, câu hỏi và câu trả lời nằm trong một repo git trên máy bạn, cạnh dự án, không bao giờ
  được đẩy lên: remote chỉ nhận mã.
- **Các phiên chờ nhau theo ràng buộc, chỉ khi thật cần.** Mặc định các phiếu chạy song song, và phiên đang chờ không tốn
  token. Phiếu tạo với `--after T-003` không nhận được trước khi T-003 xong (`claim` từ chối, mã 8). `vixtab ticket ready`
  liệt kê các phiếu chạy được ngay. T-003 vừa xong thì phiên điều phối được đánh thức với sự kiện `ready T-005` và mở phiếu
  đó. Phiên có câu hỏi thì chờ câu trả lời. Hai phiếu sửa chung một tệp vẫn chạy song song: khi phiếu đầu đã gộp, phiếu sau
  được báo rebase rồi chạy lại test. Máy hết chỗ thì phiếu xếp hàng, mở khi có phiên đóng (`--wait-gate`: lệnh mở tự chờ cổng
  mở). Phiên điều phối mở mọi phiếu sẵn sàng bằng 1 lệnh (`vixtab session open T-001 T-002 …`). Mỗi cửa sổ tự ghi số tab của
  nó ra tệp, nên VixTab không phải hỏi cửa sổ nào; các lệnh mở của 1 dự án chỉ chờ nhau vài giây lúc kiểm cổng tài nguyên,
  theo thứ tự đến (`vixtab session queue` cho xem hàng chờ mở phiên, các phiếu đã bàn giao và phiếu bị trả lại). Một phiên
  phiếu cũng có thể tự chờ phiếu khác (`vixtab wait --as T-005 T-003`).
- **Khôi phục phiên sau khi khởi động lại.** VS Code hiện lại các tab nhưng chỉ chạy tiến trình Claude của tab đang được xem, nên
  phiên ở các tab nằm sau không nhận được tin nhắn. `vixtab session restore` đưa phiên của mọi phiếu đang làm trở lại bằng 1 lệnh:
  đóng tab không có tiến trình, mở lại đúng hội thoại dùng gần nhất với nhãn và mô hình cũ, qua cùng các cổng tài nguyên, không tốn
  token. Phiên còn chạy được giữ nguyên. Khi 2 hội thoại của 1 phiếu được dùng song song, lệnh nêu tên cả 2 và không mở;
  `--session <uuid>` chỉ định hội thoại cần mở.
- **Sự kiện máy đọc được.** Mỗi thay đổi của phiếu hoặc phiên ghi thêm 1 dòng JSON vào `<home>/events.jsonl` (`claimed`,
  `session_started`, `ask`, `answered`, `handed-over`, `merged`, `pushed`, `done`, `failed`, `exit`, `released`), với `seq`
  tăng đều từng 1 kể cả khi nhiều tiến trình cùng ghi. Chương trình báo tiến độ sang hệ thống khác đọc tệp này bằng `vixtab
  events --since <seq> --follow --json` thay vì đọc markdown của bảng phiếu. Tệp xoay vòng ở 10 MB, giữ 1 tệp cũ.
- **Đếm token theo phiếu.** `vixtab ticket usage <id> [--json]` cộng token của mọi phiên của phiếu (input, output, ghi cache,
  đọc cache, số lượt), theo từng phiên và tổng: phiên headless lấy từ dòng `result` của `stream.jsonl`, tab lấy từ transcript
  của Claude Code, kể cả transcript của sub-agent. Chỉ đọc transcript, chỉ in con số.
- **Theo dõi job chạy ở máy khác.** Kết nối 1 nguồn job (ứng dụng web chạy job cho bạn trên máy khác) bằng
  `vixtab remote connect <url>`; token được đọc từ stdin, lưu trong tệp chỉ người dùng hiện tại đọc được và không bao giờ
  được in ra. `vixtab remote watch` theo dõi mọi thay đổi (mỗi máy 1 tiến trình, khởi động lại vẫn nhận đủ thay đổi đã lỡ),
  `remote show` và `remote log` cho xem trạng thái, tóm tắt, commit và log. `vixtab remote open <id>` mở kết quả của job
  trên máy bạn: worktree trên nhánh của job, tệp `.vixtab-result.md` và 1 tab Claude có sẵn lời nhắc, dùng tài khoản Claude
  của bạn, không mở cổng nào. Tab mở trong cửa sổ VS Code của bản clone (cửa sổ chính của nó, nếu không có thì cửa sổ phiếu),
  dù lệnh chạy từ cửa sổ nào; `--trust` trả lời 1 lần câu hỏi tin cậy thư mục của Claude Code khi bản clone chưa được tin cậy.
  Giao thức để nguồn job nào cũng làm được: [docs/remote-protocol.md](docs/remote-protocol.md).
- **Job từ xa ngay trong VS Code.** Khi đã kết nối nguồn job, cửa sổ VS Code đầu tiên thấy chưa có `remote watch` sẽ tự chạy 1
  tiến trình (dừng theo cửa sổ đó, cửa sổ khác tiếp quản; các cửa sổ còn lại đọc bộ nhớ đệm của nó). Bảng VixTab có nhóm
  **Remote jobs**: các job trong 14 ngày gần nhất với trạng thái, kết quả, nhánh; mở 1 job để xem tóm tắt, commit, pull request,
  token, thời gian chạy, các phiên và các quyết định. Mỗi job có **Open result**, **Open on the web** và **Show log** (kênh output
  theo dõi log khi job đang chạy). Job `done`, `failed`, `cancelled` (kể cả bị từ chối) hoặc chờ bạn trả lời (`needs-answer`) có
  1 thông báo kèm nút *Open result*, *Open on the web*; chỉ 1 cửa sổ hiện thông báo, ưu tiên cửa sổ đang dùng (tắt bằng
  `vixtab.remote.notify`). Extension không đọc token: mọi việc đi qua lệnh `vixtab remote …`.
- **Mở lại chính phiên của job trong tab của bạn.** Khi máy chạy job còn giữ transcript của phiên làm việc
  (`transcript: true`), `remote open` xin transcript đó, chờ tải lên tối đa 3 phút, kiểm SHA-256 rồi nhập thành 1 phiên của
  bản clone trên máy bạn: tab hiện lời nhắc, câu trả lời và lệnh của job, câu hỏi tiếp theo chạy với ngữ cảnh đó bằng tài
  khoản của bạn. Lời nhắc có sẵn nói rõ đường dẫn worktree đã đổi. Bước nào hỏng thì tab mở trên `.vixtab-result.md` như trước
  và kết quả in ra lý do (`transcript: not used — …`). `vixtab session import <tệp.jsonl[.gz]> --cwd <thư mục> --label <nhãn>`
  chỉ làm bước nhập. Định dạng transcript của Claude Code không công khai: `vixtab doctor` kiểm lại sau mỗi lần Claude Code
  cập nhật.
- **Chạy trên máy bạn các job nguồn job giao cho máy này.** `vixtab remote watch --jobs` liệt kê mỗi job được giao 1 lần
  (`--json`: mỗi job 1 dòng `{"type":"job", …}`) và không tự khởi động gì. `vixtab remote accept <id>` tạo phiếu `<id>` với lời
  nhắc của job làm yêu cầu, nhận phiếu trên nhánh của job tính từ `<remote>/<base>`, rồi mở 1 tab nhãn `<prefix>-<id>` có sẵn lời
  nhắc (chưa gửi) kèm chỗ làm việc và cách kết thúc (`merge`, `pr` hoặc `push-branch`). Khi tab còn chạy, `remote watch` báo cho
  nguồn job các sự kiện `busy`, `idle`, `merged` kèm commit, `pushed`, `usage` (tổng token của phiên và các sub-agent) và
  `closed`; không gửi lời nhắc, transcript hay mã. `vixtab remote decline <id> [--reason "…"]` báo 1 lần rằng bạn không chạy job đó.
- **Nhận job được giao ngay trong VS Code.** Tiến trình `remote watch` do extension chạy có thêm `--jobs`. Mỗi job mới được giao
  cho máy này hiện 1 thông báo (tên job, kho mã) với 3 nút: **Open** chạy `remote accept` (phiếu, worktree trên nhánh của job,
  1 tab có nhãn với lời nhắc của job nằm sẵn trong ô nhập, chưa gửi), **Later** để lại sau, **Decline** hỏi lý do (không bắt
  buộc) rồi chạy `remote decline`. Job được giao nằm đầu nhóm **Remote jobs** cho tới khi bạn mở hoặc từ chối; mở rộng 1 job để
  xem kho mã, nhánh, cách kết thúc và lời nhắc. Khi máy đang bận (cổng tài nguyên: CPU, RAM, hạn mức gói Claude), Open và Open
  result hỏi bạn có mở tab dù vậy không (`--no-gate`).

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/dependencies-dark.svg"><img src="docs/images/dependencies.svg" alt="Các phiên chờ nhau theo ràng buộc: phiếu phụ thuộc, câu hỏi, tệp dùng chung, cổng tài nguyên" width="100%"></picture>

- **Cổng tài nguyên thay cho trần số phiên.** Chỉ mở tab mới khi RAM đang dùng không quá 92 % (tính cả phần dành cho các tab vừa
  mở trong 90 giây; đổi bằng `sessions.maxRam`), đồng thời swap, bộ nhớ cam kết (Windows) và CPU đều còn chỗ. Lượt nặng (trọn bộ test, E2E, dựng, trình duyệt) đi qua các ô co giãn dùng chung
  cho mọi dự án trên máy (khoá ở `~/.vixtab/locks`; `vixtab heavy --show` cho biết lượt nào của dự án nào đang giữ ô; lượt
  kiểm thử của `ticket merge` dùng chung các ô này), có trần bộ nhớ: cgroup trên Linux (không có phiên systemd của người dùng thì dùng cgroup v2 được uỷ quyền, nếu không có thì dùng `prlimit`), Job Object trên Windows.
  Lượt chạm trần rồi kết thúc đỏ được báo `did not finish: out of memory`, kèm trần, mức cao nhất (trên Windows tính cả lần xin bị từ chối) và thiết lập cần tăng
  (`--mem`, `heavy.mem`, `merge.mem` hoặc `headless.mem`); như khi quá giờ, không test nào được ghi là đạt hay đỏ. Lượt
  đã ghi xong báo cáo (`{report}`) thì tính là chạy xong: test đỏ vẫn được nêu tên, tệp đạt vẫn được ghi. VixTab hỏi chính
  cơ chế đặt trần, không suy đoán: với `prlimit`, khi không có trần, hoặc với systemd trước bản 253 thì lượt đó vẫn báo đỏ như trước.
  Lượt nặng được chạy khi 1 trong 2 quy tắc về bộ nhớ cho phép. Quy tắc 1 là giới hạn cố định: RAM trống còn đủ trần của lượt
  cộng 4 GB, bộ nhớ cam kết (Windows) kể cả trần đó không quá 85 %. Quy tắc 2 dựa trên số đo, chỗ trống phải đủ cho: mức cao nhất
  của 19 lượt xanh cùng loại có tỷ lệ tệp kiểm thử tương đương hoặc cao hơn, phần các lượt đang chạy còn có thể lấy thêm, và phần
  dự trữ bằng mức tăng lớn nhất của các chương trình khác trong khoảng thời gian tương đương. Khi chưa đủ số đo, chỉ quy tắc 1
  quyết định. Lượt phải chờ cho biết còn thiếu bao nhiêu GB và chương trình nào đang giữ nhiều nhất. Giới hạn do bạn tự đặt
  (`heavy.maxCommit`, `heavy.headroomMB`) có hiệu lực với cả 2 quy tắc.
  Các ô cũng chia số CPU của máy. Dự án có lượt chạy dùng nhiều nhân (bộ chạy test 20 luồng) khai
  `"heavy": { "cpus": 20, "minCpus": 8 }` (hoặc cho 1 lượt: `vixtab heavy --cpus 20 --min-cpus 8`). Mỗi lượt giữ 1 phần CPU
  của máy: số được cấp, hoặc số CPU / `heavy.slots` của dự án nếu không khai. Lượt có khai chỉ bắt đầu khi còn trống ít
  nhất `minCpus` (mặc định bằng `cpus`), nhận số CPU còn trống tối đa `cpus`, và lệnh của nó đọc số này ở biến
  `VIXTAB_HEAVY_CPUS`. Khi chờ, lệnh in lý do, ví dụ `CPUs: 40/44 held, this run needs 8 (wants 20)`. CPU của lượt có khai
  bắt đầu trong 90 giây gần nhất được cộng vào số đo CPU. Dự án không khai `heavy.cpus` thì mỗi bước kiểm thử giữ
  số CPU đã đo được ở các lượt gần đây của bước đó (mức cao nhất trong 20 lượt, tính chung mọi phần chạy song song); bước chưa có
  số đo vẫn tính theo số ô như cũ.
  Các lượt đang chờ của mọi dự án xếp chung 1 hàng, lượt đến trước được phục vụ trước. Lượt đến sau chỉ chạy trước khi lượt đứng
  trước vẫn đủ chỗ bên cạnh nó và mọi lượt đến sau khác. Nhờ vậy 1 lượt đang chờ bắt đầu muộn nhất là khi các lượt đã giữ ô hoặc
  đứng trước nó lúc nó đến đều kết thúc, dù sau đó có bao nhiêu lượt nhỏ và các lượt đó chạy lâu đến đâu. Lượt xin gần hết máy
  không chừa chỗ cho lượt khác, nên các lượt đến sau phải chờ tới khi nó bắt đầu; khai `minCpus` thì nó bắt đầu sớm hơn và ít
  lượt phải chờ hơn.
  `vixtab heavy --show` cho biết CPU của từng lượt, tổng CPU đang giữ và các lượt đang chờ. Trên Windows có hơn 64 CPU logic, VixTab đo đủ mọi
  nhóm bộ xử lý và khởi chạy mỗi lượt nặng, mỗi phần của bước `split`, trong nhóm còn trống nhiều nhất.
- **Test đã đạt thì không chạy lại.** `vixtab test` chạy các bước `tests` trong `vixtab.config.json`. Mỗi tệp test có khoá gồm
  lệnh, các chương trình mà lệnh khởi chạy (nâng cấp bun hay node thì mọi test chạy lại; tệp thực thi được hỏi `--version`,
  script chỉ được tính theo tệp và nội dung, VixTab không khởi chạy script khi lập kế hoạch; phiên bản được chọn ở nơi khác
  sau 1 script không đổi thì không nhận ra, khi đó chạy `vixtab test --no-cache`), nền tảng, nội dung của tệp và các tệp nó
  import; tệp đã đạt trên đúng nội dung đó, ở worktree này hay worktree khác của dự án, được bỏ qua. Test khởi chạy tiến
  trình, tự tìm tệp cạnh mã nguồn hoặc import đường dẫn không xác định được thì phụ thuộc mọi tệp, trừ khi `deps` hoặc chú
  thích `// vixtab-test-deps:` khai báo phạm vi. Lỗi khi quét hay băm thì tệp vẫn chạy. Bước có `{report}` chỉ ghi nhận xanh
  những tệp mà báo cáo JUnit cho thấy đã đạt. Lượt chạy kết thúc với mã thoát 0 mà báo cáo thiếu tên tệp nào (ví dụ 1 test gọi
  `process.exit(0)` làm các tệp sau không được chạy) thì tệp đó chạy lại ngay, mỗi tệp 1 tiến trình riêng, và kết quả này được
  tính. Tệp chạy riêng vẫn không có test nào trong báo cáo thì lượt chạy vẫn xanh, tệp được nêu tên trong 1 dòng và không được
  ghi nhận. Lượt đỏ không ghi nhận tệp mà lỗi của lượt đó chỉ tới, và không ghi nhận tệp nào khi báo cáo không giải thích được
  lỗi. VixTab cộng mọi bảng tổng kết test có trong kết quả in ra, nên test nào khởi chạy trình chạy test khác thì giữ lại kết
  quả của trình đó, không in ra; nếu in, lượt đỏ có thể không ghi nhận tệp xanh nào và các tệp đó phải chạy lại. Bước không
  có `{report}` thì lệnh đỏ không nêu tên test nào: khi `main` đang đỏ ở lệnh đó, phiếu làm lệnh đó đỏ thêm 1 chỗ nữa không
  phân biệt được với `main` và vẫn được gộp.
  **Theo dõi phụ thuộc thực tế** (thử nghiệm, mặc định tắt; bật bằng `"observe": true` cho bước có `files` chạy bằng bun
  hoặc node). Khi bật, 1 tệp test cần chạy có thể bị bỏ qua sai, vì bộ ghi vết không thấy hết những gì test dùng: ví dụ trong
  tiến trình bun, lệnh import không có phần mở rộng (`./util`) hoặc import gói workspace (`@x/lib`), và tệp do `bun build`
  đọc. Chỉ bật để thử, và chạy `vixtab test --no-cache` trước khi tin vào kết quả xanh. Khi không bật, quy tắc tĩnh quyết định
  và bản ghi cũ lúc bật không làm tệp nào thành xanh. Cách hoạt động khi bật: mỗi tiến trình của lượt test nạp 1 bộ ghi vết
  nhỏ (qua `BUN_OPTIONS` `--preload=…` và `NODE_OPTIONS` `--import=…`, nối thêm vào giá trị sẵn có), ghi lại các module đã
  nạp, tệp đã đọc, đường dẫn đã tra và thư mục đã liệt kê trong worktree, của chính tệp test và mọi tiến trình nó khởi chạy
  (ví dụ CLI). Tệp test xanh lưu tập này cạnh khoá tĩnh (tối đa 4 phiên bản); lần sau tệp chỉ chạy lại khi 1 thứ bộ ghi vết
  thấy nó dùng thay đổi, không phải mỗi lần `src/` đổi. Tệp mà lượt chạy không chứng minh được gì (bộ chạy không được ghi vết,
  tiến trình con bị bỏ biến môi trường) giữ quy tắc tĩnh, có dòng báo lý do. `deps` vẫn nằm trong khoá, dành cho tệp do chương
  trình khác bun, node đọc; `--explain` báo tệp chỉ chạy vì 1 mục `deps` mà bộ ghi vết không thấy nó dùng, mỗi mục `deps` được
  các tệp đã ghi vết dùng bao nhiêu, đếm lý do chạy lại, và nêu tệp dùng gần hết mã nguồn của dự án. bun chạy mỗi tệp trong 1
  tiến trình riêng khi chi phí khởi động thêm không quá 10 % thời gian của bước, nếu không thì quy từng thao tác về đúng tệp
  trong cùng lô; `VIXTAB_OBSERVE_ISOLATE=1|0` ép cách chạy. vitest, jest (có bộ nạp module riêng) và các ngôn ngữ khác giữ quy
  tắc tĩnh. `--explain` cho biết tệp nào sẽ chạy và lý do; `vixtab cache run` dùng chung kho này cho 1 lệnh trong script cổng
  riêng của dự án. Chương trình gộp và `ticket finish` kiểm thử qua cùng kho: có `tests` thì bàn giao không cần `--`, các bước
  `tests` là cổng, tệp đã đạt trên đúng đầu vào (trong `vixtab test` của phiên, worktree khác, lô trước) không chạy lại, còn
  sau khi `main` đổi thì chỉ chạy các tệp có đầu vào bị đổi. Không có `tests` thì lệnh kiểm thử (`test`, hoặc lệnh sau `--`,
  riêng cho lệnh đó) có khoá theo cả cây: cây đã xanh thì không chạy lại. Trước mỗi lượt có 1 dòng nói bộ đệm tiết kiệm được
  gì (`tests: unit 3/29 files to run (26 already green on identical inputs), types already green`), dòng thời gian cũng ghi
  (`tests-pre 1m02s (3/29 run)`), sự kiện `merged` / `failed` có `cache` (`ran`, `cached` theo pha). `--full` và `vixtab gate
  --full` chạy mọi tệp và làm mới kho. Có `tests` thì `merge.select.affected` không dùng đến. Các bước liền nhau cùng `group`
  chạy song song trong 1 slot nặng, chia đều số CPU của lượt chạy (`VIXTAB_HEAVY_CPUS` nếu có, không thì số CPU của máy; mỗi
  bước ít nhất 1) vào `VIXTAB_HEAVY_CPUS` của từng bước, mỗi dòng đầu ra có tiền tố `[<bước>] `; bước đỏ đầu tiên dừng các
  bước cùng nhóm và cả lượt. Bước có `split` (từ 2 đến 32, cần `files`, không đi cùng `group`) chia các tệp cần chạy thành tối
  đa chừng ấy phần theo thời gian của lần chạy xanh gần nhất của từng tệp (tệp lâu nhất vào phần nhẹ nhất; tệp chưa từng xanh
  tính bằng trung bình), các phần chạy song song như các bước của 1 nhóm (tiền tố `[unit#2] `, biến `VIXTAB_TEST_PART=2/4`);
  bước chỉ xanh khi mọi phần xanh, phần đỏ được báo ngay còn các phần khác chạy tiếp để ghi nhận tệp xanh (`"stopOnRed":
  true`, hoặc lượt kiểm thử lại trong khoá sau khi `main` đổi, thì dừng hết), bản ghi vẫn theo từng tệp nên chia lại không làm
  tệp đã xanh chạy lại. Thời gian của từng tệp lấy từ `{report}` JUnit, quy đổi để tổng các tệp bằng thời gian thực của lượt
  chạy; không có báo cáo thì chia đều. `"split": "auto"` (hoặc `{ "max": N, "cpusPerPart": C }`) tự chọn số phần ở mỗi lượt:
  `min(max hoặc số CPU / cpusPerPart (mặc định 4), ceil(tổng thời gian / tệp chậm nhất))`, ít nhất 1, và in cách chọn. Sau
  lượt chạy có `split` hoặc `group`, và trong `--explain`, dòng `floor: <tệp> 249 s — …` báo tệp chiếm từ 1/2 phần dài nhất
  trở lên: thêm phần không nhanh hơn được, cần làm tệp đó nhanh hơn hoặc tách tệp. `vixtab test --stats` liệt kê các tệp chậm
  nhất (thời gian xanh gần nhất, trung vị các lần gần đây), tổng thời gian, phần dài nhất; `--explain` nêu mục `deps` khiến
  các tệp chạy lại; `vixtab test --suggest-deps` tìm tệp kiểm thử nào thật sự tham chiếu từng thư mục trong `deps` (import,
  require, chuỗi đường dẫn) và in đối tượng `deps` hẹp hơn để dán vào cấu hình (không cần đầy đủ tuyệt đối: phụ thuộc còn
  thiếu được phát hiện trên `main` và ghi nhận, xem mục ngay sau); với bước bật ghi vết, tệp mà 1 tệp test đã dùng khi chạy
  cũng tính là tham chiếu, và mục `deps` có mọi tệp test đều đã có tập ghi vết được giữ nguyên. `vixtab doctor`, và `vixtab
  test` 1 lần mỗi ngày, nhắc khi 1 mục `deps` khớp nhiều tệp mà chưa tới 1/2 số tệp kiểm thử đọc nó, khi 1 bước bật
  `"observe": true`, và khi 1 bước có `files`, không có `split`, chạy quá 3 phút. `after` nêu các bước mà 1 bước cần kết quả:
  bước này luôn chạy sau chúng, và bước không có `files` được nêu ở đó (ví dụ bước dựng) chạy lại dù đã xanh, khi worktree
  chưa có kết quả của nó, hoặc khi thư mục nó tạo ra đã bị xoá hay bị sửa. VixTab tự nhận ra các thư mục đó (trong phần git bỏ
  qua) sau mỗi lần bước có `inputs` chạy xanh. Khi chúng còn nguyên, test đỏ làm bước dựng chạy lại 1 lần, cùng các bước liên quan;
  test đó vẫn đỏ thì từ đó bước dựng không chạy lại vì nó nữa, và kết quả in ra tên bước đã bỏ qua kèm lệnh để chạy lại:
  `vixtab test --step <bước> --no-cache`. Trường hợp không xác định được (bước không ghi gì trong worktree, có ghi ra ngoài
  worktree, test cũng ghi vào cùng thư mục, hoặc việc xem thư mục mất hơn 1/10 thời gian của bước) thì bước chạy lại sau mỗi lần
  test cần nó đỏ mà nó không chạy trong lượt đó.
  Bước không khai `after` được coi là cần mọi bước không có `files` đứng trên nó; `"after": []` nghĩa
  là không cần bước nào. `vixtab test --step <bước>` cũng chạy trước các bước mà bước đó cần (`build runs first: unit builds on
  it`). Nên ghi `"after": []` ở bước kiểm thử đứng dưới bước kiểm tra kiểu hoặc lint, để các bước đó không
  chạy lại ở mỗi lô khi đã xanh hay vì 1 test đỏ, và khi chúng đỏ trên `main` thì lần kiểm `main` vẫn kết luận được về bước kiểm thử. `"order": "fail-fast"` chạy trước các bước không có gì để chạy, rồi các bước có tỉ lệ đỏ trên
  mỗi phút chạy cao nhất (theo 20 lượt gần nhất của từng bước), vẫn giữ nhóm và không chạy bước nào trước bước mà nó cần. Gộp các gói dùng chung phần biên dịch
  vào 1 lệnh (`cargo test -p a -p b -p c`) để phần chung chỉ biên dịch 1 lần. Chi tiết ở mục "Incremental tests" của README
  tiếng Anh.
- **Kiểm chứng `main` ở chế độ nền.** Tệp test dùng 1 tệp theo cách không quy tắc nào nhận ra (đường dẫn ghép lúc chạy, chương
  trình khác đọc, thư mục được liệt kê) sẽ bị bỏ qua khi tệp đó đổi. Vì vậy sau mỗi lần merge, VixTab chạy toàn bộ kiểm thử
  trên commit mới nhất của `main`, không dùng bộ đệm, trong worktree riêng `<home>/wt-verify`. Tính năng bật sẵn cho dự án có
  `tests` hoặc `merge.select`; `"verify": false` để tắt. Lượt kiểm chứng tính vào giới hạn slot nặng như mọi lượt khác, chỉ
  lấy slot khi không lượt nào cần, và trả lại khi có merge hoặc phiên chờ; tệp test mà chương trình gộp vừa chạy trên đúng
  commit đó trong `wt-merge` không chạy lần thứ 2; slot này giữ đủ số CPU cho các phần chạy song song của lượt. Khi thời gian
  đã nhường bằng thời gian dự kiến của phần còn lại, nó giữ slot tới hết để không bị hoãn mãi. Tệp test đỏ được chạy lại riêng
  rồi chạy trên commit gần nhất từng đạt và chia đôi các commit ở giữa để tìm commit gây lỗi. Tệp xanh khi chạy riêng thì
  VixTab chạy lại đúng lượt đã đỏ: xanh thì ghi là test chập chờn (`vixtab flaky`), đỏ thì ghi `red only together with other
  files of its run` và tìm commit gây lỗi bằng cả lượt đó. Lượt do merge yêu cầu mà không chạy hết được liệt kê là `not finished on
  <commit>`; lượt đó chỉ được chạy lại trên commit sau khi còn phiếu chờ kết quả. Trong lượt merge, test này được chạy riêng nên không chặn phiếu nào;
  chỉ lần kiểm chứng mới đưa nó ra khỏi danh sách. Kết quả đó còn giá trị trên commit sau khi `main` chưa đổi thứ gì mà lượt đỏ
  dùng tới. Nếu `main` đã đổi, lượt đó được chạy lại với mỗi phiếu có đổi thứ nó dùng: xanh thì phiếu đi tiếp; đỏ, ở lượt đó
  hoặc đỏ giống vậy ở lượt khác, thì `main` được hỏi về đúng lượt vừa chạy trước khi kết luận về phiếu. Điều không biết chắc
  được tính là đã đổi: tệp test có khai báo phụ thuộc (`deps`, `vixtab-test-deps`) import tệp mà commit không có, hoặc nêu tệp
  git bỏ qua trong `new URL(…, import.meta.url)`; tệp test có theo dõi (`observe`) chưa có dấu vết của lượt xanh nào khớp với
  commit: chưa có dấu vết, hoặc test đã dùng tệp git bỏ qua, kể cả khi chỉ liệt kê thư mục có tệp đó. Phiếu không đổi thứ gì mà
  lượt đỏ dùng tới thì không bị tính lỗi: phiếu đi tiếp; lần kiểm chứng, khi đang bật, chạy lại lượt đó trên `main`. Khi 1 tệp đang tự đỏ trên `main`, không ai phân biệt được phiếu làm tệp đó đỏ thêm lúc chạy
  cùng tệp khác; lỗi này chỉ có thể lộ ra sau khi `main` đã sửa tệp đó, ở lượt chạy có cả 2 tệp. Lượt merge chỉ chạy phần cần chạy,
  nên lỗi mà 1 tệp test gây cho tệp bên cạnh có thể tới lần kiểm chứng sau khi push mới lộ ra, nếu ở đó 2 tệp nằm trong cùng 1 lệnh. Kết quả gồm tệp test, commit và phiếu, báo qua sự kiện `main-red`, `vixtab wait`, `vixtab status`, `gate
  status`, `doctor` và dòng thời gian. Commit chỉ bị bỏ qua khi bước dựng đỏ 2 lần ở đó. Test đỏ cả trên commit từng đạt thì
  được báo là không do commit nào (ngày giờ, công cụ cập nhật). Test mà 1 lần merge đã chạy đạt nhưng lần kiểm chứng vẫn đỏ thì
  được chạy cả trên đúng commit của lần merge đó: đỏ thì test chỉ đỏ trong `wt-verify`, mục này được giữ tới khi lần kiểm
  chứng xanh; xanh thì 1 commit sau đó gây lỗi và VixTab tìm commit ấy. Cùng 1 lỗi chỉ báo 1 lần.
  Các tệp mà commit gây lỗi đã đổi và chưa quy tắc nào nối với test trở thành phụ thuộc của test, lưu ở
  `<home>/learned-deps.json`: lần sau đổi tệp đó thì test chạy trước khi merge, `--explain` ghi `learned from <commit>`. Trong
  lúc 1 test còn đỏ trên `main`, mọi lần merge đều chạy test đó; test hỏng đúng như trên `main` không chặn merge mà được nêu
  tên trong kết quả (`red_on_main`), test hỏng thêm thì vẫn chặn. Căn cứ là lượt chạy trên đúng commit mới nhất của `main`. Khi
  chỉ biết 1 commit cũ hơn bị đỏ, kết quả đó vẫn được dùng nếu từ đó `main` và phiếu không đổi đầu vào nào của test; nếu `main`
  đã đổi, chương trình gộp chạy lại các test đó trên `main` trong `wt-merge`, 1 lần cho mỗi commit. Khi
  không dùng được `wt-merge` (`"gateWorktree": false` hoặc đang tạm ngừng), hoặc khi test chỉ đỏ lúc chạy cùng tệp khác mà
  `main` đã được hỏi về đúng test đó và chưa có kết quả cuối cùng, chương trình gộp hỏi lần kiểm chứng. Lần kiểm chứng
  chạy trước các test đang được liệt kê là đỏ và các lượt mà merge hỏi, rồi mới chạy phần còn lại. Kết quả đã chắc chắn có
  giá trị ngay cho các lượt gộp trên đúng commit đó (`vixtab verify status` cho xem); danh sách test đỏ và thông báo chỉ
  có khi lượt kiểm chứng xong. Nếu đang chạy dở bộ kiểm thử của 1 commit cũ hơn, nó trả lời giữa 2 phần việc rồi chạy
  tiếp; các tệp đã đạt vẫn được tính. Phiếu giữ nguyên chỗ trong hàng tới khi có kết quả, không giữ slot, khoá hay
  worktree nào, nên các phiếu khác vẫn được gộp; khi `main` đã tiến qua phiếu đang chờ 1 lần thì kết quả của phiếu đó có
  trước lượt gộp kế tiếp. Phiếu bị trả lại kèm câu `hand over again once main is verified` khi không có gì để chờ: tính
  năng kiểm chứng đã tắt, lượt kiểm chứng bị dừng, không cài đặt được commit đó hoặc chỉ kết luận được ở cuối lượt, hay
  phiếu không có slot nặng riêng (`merge.heavy: false`, `--no-heavy`, lệnh gộp chạy bên trong 1 slot). Phiếu đó, và mọi phiếu khi
  tính năng kiểm chứng đã tắt, không chờ được: không có `wt-merge` thì phiếu bị trả lại, thông báo nêu rõ việc cần làm; nếu tính
  năng kiểm chứng đã tắt thì chạy `vixtab verify` rồi bàn giao lại. `vixtab verify` kiểm chứng ngay; `vixtab verify --wait
  <commit>` dành cho script phát hành (mã thoát 0: đã kiểm chứng, 1: có test đỏ); `vixtab verify status` liệt kê phụ thuộc đã
  ghi nhận. `merge.select.fullAfterHours` không còn tác dụng.
- **Cảnh báo tệp kiểm thử không thuộc bước nào.** `vixtab test`, `vixtab test --explain`, cổng merge và `vixtab doctor` báo khi
  tệp kiểm thử (khóa `tests.testFiles`, mặc định theo tên thông dụng như `*.test.*`) không khớp `files` của bước nào; chỉ cảnh
  báo, không đổi việc được chạy. `"testFiles": []` tắt kiểm tra; nên thêm 1 bước gom (catch-all) cuối nhóm.
- **Kiểm tra tổng hợp chạy 1 lần cho mỗi lô** (`"merge": { "final": "<lệnh>" }`): dựng chéo nền tảng, kiểm giấy phép và phụ
  thuộc, thử đóng gói. Lệnh chạy sau khi kiểm thử của lô đạt, trên commit sẽ được đẩy; không chạy khi `merge.select` cho biết
  thay đổi không cần kiểm thử hoặc chỉ cần kiểm tra tài liệu. Lệnh nhận môi trường như lệnh kiểm thử, thêm `VIXTAB_FINAL=1`,
  dùng 1 ô nặng và `merge.testTimeout`. Các bước kiểm thử không có `files` mà worktree đó chưa có kết quả chạy lại trước lệnh
  này, dù đã xanh; `"final": { "run": "<lệnh>", "after": ["build"] }` nêu riêng bước mà lệnh cần, `"after": []` nghĩa là không
  cần bước nào. Đỏ hay quá thời gian thì không đẩy, từng phiếu được kiểm thử trong worktree của chính nó để tìm phiếu gây lỗi
  (`Tests failed (merge.final, exit 2) — NOT pushed to main.`).
- **Cấu hình không còn tác dụng.** `merge.pre`, `shortFirst`, `aging`, `watchConflicts`, `preJustInTime`, `lockedSlot`,
  `lockedPriority` và `train` điều chỉnh hàng chờ khoá của VixTab 1.0. Cấu hình còn các mục này vẫn chạy được, `vixtab doctor` nêu
  tên các mục đó.
- **Tiến độ cho mọi lần chờ lâu.** Merge, `vixtab heavy`, `vixtab gate --full`, `session open --wait-gate` và `vixtab usage
  wait` in 1 dòng khi bắt đầu mỗi pha và 1 dòng mỗi 30 giây trong pha: đã chạy bao lâu, dự kiến bao lâu, còn bao lâu, đang ở
  bước nào, phiếu đang chờ thì đứng ở lô thứ mấy (`[merge T-035, T-036] tests-pre ████████──────────── 42% 2m30s of ~6m, eta
  3m30s · step 7/19 unit`). Ước lượng lấy từ trung vị các lần chạy gần đây; lệnh test in dòng `::vixtab-step <i>/<n> <tên>`
  thì ước lượng tính theo từng bước. Bước kiểm thử có `files` đếm tệp xong theo đầu ra của trình chạy (1 tệp xong khi tệp kế
  tiếp được in tên) và ước lượng theo thời gian đo của từng tệp còn lại. Trong Claude Code (`CLAUDECODE=1`), bun test không in
  tên tệp đạt, nên bước chạy `bun test` được chạy không có `CLAUDECODE` và VixTab chỉ in lại phần bun sẽ in khi có biến đó;
  `VIXTAB_TEST_BUN_PATHS=0` tắt việc này. Khi biết tỉ lệ đã xong (theo ước lượng thời gian, không có ước lượng thì theo số tệp
  xong), dòng có thanh ký tự 20 ô và phần trăm, tối đa 99 % tới khi pha kết thúc; phiếu chờ lô trước (`wait-batch`) giữ chữ
  (thứ tự, thời gian còn lại), không có thanh. Bước có `split` thêm 1 dòng cho mỗi phần, mỗi phần 1 thanh riêng (`unit#1
  ██████████████▌───── 73% 7/9 files`). `VIXTAB_PROGRESS_BAR=ascii` vẽ thanh dạng `[####----]`, `=0` tắt thanh, giữ chữ như
  trước; đầu ra JSON luôn giữ chữ. Khoảng in đổi bằng `progress.intervalSec` (0 = chỉ in khi đổi pha) hoặc
  `VIXTAB_PROGRESS_SEC`. `vixtab progress` xem từ terminal khác (`--all`: mọi dự án trên máy, `--watch`: vẽ lại tại chỗ mỗi 2
  giây trên terminal), `vixtab gate status` liệt kê các lượt cổng merge của dự án, các phiếu đã bàn giao và phiếu bị trả lại,
  `vixtab ticket show <id>` thêm 1 dòng cho biết phiếu đang ở đâu: pha của lô, hoặc thứ tự trong hàng và thời gian còn lại.
  Thanh trạng thái VS Code hiện mỗi thao tác đang chạy của dự án trong cửa sổ bằng 1 thanh ngắn 5 chấm (`T-050 ●●●○○ 58% 3m`),
  chú thích khi rê chuột có thanh cho từng thao tác và từng phần của bước `split`; kể cả cửa sổ phiếu. Chi tiết ở mục
  "Progress" của README tiếng Anh. Phiếu của tab Claude đang chọn đứng đầu, đánh dấu `▸`. Khi số việc đang chạy vượt
  `vixtab.statusBarMaxItems` (mặc định 3, từ 1 đến 6), thanh hiện việc của phiếu đó và 1 dòng tổng (`5 running ●●●○○ · 1 in
  line · next T-051 in 2m`); chú giải khi rê chuột vẫn liệt kê đủ.
- **Dòng thời gian các tab phiếu.** View **Timeline** trong VS Code (dưới cây VixTab, hoặc lệnh *VixTab: Open Timeline* mở
  trong tab soạn thảo) vẽ mỗi phiếu thành 1 hàng Gantt: đang làm, đang hỏi (dấu ❓ kèm câu hỏi), các pha của mỗi lần merge (chờ
  lô trước, chờ slot, test kèm từng bước, push) với kết quả, dấu mốc khi phiếu được bàn giao hoặc bị trả lại, pha lỗi viền đỏ,
  pha đang chạy kéo dài tới hiện tại kèm % và thời gian còn lại; thêm 1 hàng cho khoá `merge-main` và 1 dải cho các slot nặng
  của máy, tô màu theo dự án. Đầu view có dải *Running now* khi có thao tác đang chạy: mỗi thao tác 1 hàng với thanh theo màu
  giao diện (phần đã xong đậm, phần còn lại tới lúc dự kiến xong nhạt), kèm %, số tệp, thời gian còn lại; bước `split` có
  thanh riêng cho từng phần; lượt chờ trong hàng hiện thứ tự. Nút **Rows / Columns** đổi giữa 1 phiếu 1 hàng và 1 phiếu 1 cột
  (nhớ theo workspace, mặc định lấy từ `vixtab.timeline.orientation`). Bấm vào 1 hàng để chuyển tới tab của phiếu đó. `vixtab
  timeline [--since 6h|24h|all] [--json]` in cùng dữ liệu ở terminal. Mỗi pha kết thúc ghi 1 dòng vào `<home>/timeline.jsonl`,
  không ghi vào `events.jsonl`. Chi tiết ở mục "Timeline" của README tiếng Anh.
- **Canh hạn mức gói Claude.** VixTab tự đọc hạn mức của tài khoản như lệnh `/usage` của Claude Code, không cần cài thêm công
  cụ nào. Khi phiên 5 giờ hoặc hạn mức tuần chạm ngưỡng (mặc định 96 %, chỉnh ở *VixTab: Usage Limit* hoặc
  `vixtab usage limit`), phiên điều phối đóng các tab phiếu nhưng giữ phiếu ở ⏳ DOING, chờ tới giờ đặt lại mà không tốn token,
  rồi mở lại từng phiếu làm tiếp từ chỗ dừng. Panel VixTab có dòng **Claude usage** cho xem hạn mức hiện tại.
- **Hỏi đáp gọn.** Phiên bị vướng hỏi bằng `vixtab ticket ask`; câu hỏi ghi vào phiếu trên bảng phiếu, phiên điều phối được đánh thức
  và trả lời một lần.
- **Dọn dẹp an toàn.** `done` từ chối đẩy mã chưa qua test, dừng tiến trình còn chạy trong worktree, xoá hết thư mục worktree
  (kể cả `node_modules`; liên kết, junction chỉ bị gỡ, không đụng tới đích). Tệp còn bị giữ mở thì `done` vẫn hoàn tất, báo rõ
  tệp nào còn lại, mã lỗi, dung lượng; chạy `vixtab worktree prune` sau để xoá nốt. Không bao giờ
  dừng VS Code, Claude Code, sshd hay vỏ hệ điều hành. `vixtab worktree list` liệt kê từng worktree: trạng thái phiếu, nhánh đã
  gộp chưa, thay đổi chưa commit, dung lượng và các thư mục build. `vixtab worktree prune` gỡ worktree còn sót (phiếu ✅ DONE,
  nhánh đã lên `main` mà không ai nhận, thư mục git không còn biết); không bao giờ đụng phiếu ⏳ DOING, ❓ ASK hay worktree còn
  thay đổi chưa commit hoặc commit chưa lên `main`.
- **Worktree nhẹ.** `vixtab doctor` cảnh báo khi bộ đệm gói của bun hoặc pnpm nằm khác ổ với các worktree: khi đó mỗi worktree
  nhận 1 bản chép đầy đủ (đo được 606 MB mỗi worktree, so với khoảng 11 MB khi liên kết cứng), kèm cách sửa (ví dụ
  `[install.cache] dir = "E:/cache/bun"` trong `~/.bunfig.toml`). Dự án Rust được nhắc dùng chung `CARGO_TARGET_DIR` hoặc
  sccache thay cho 1 thư mục `target/` riêng ở mỗi worktree. VixTab chỉ phát hiện và hướng dẫn, không tự đổi cài đặt máy.
- **Chỗ trống trên ổ đĩa.** Thư mục build làm đầy ổ: mỗi worktree của phiếu có 1 bộ riêng, bộ của `wt-merge` được giữ lại để lô sau
  chạy nhanh và không ai dọn. Dòng `room` của `vixtab status` và `vixtab doctor` nêu dung lượng trống của từng ổ mà dự án ghi vào,
  dung lượng đã mất đi trong lô gần nhất và các thư mục build lớn nhất; dòng này thành cảnh báo khi chỗ trống ít hơn dung lượng đã mất
  trong lô gần nhất, hoặc khi chương trình gộp đang chờ chỗ trống.
  **Ổ đầy không phải là test đỏ:** lượt kết thúc đỏ vì gặp ổ đầy được báo `Tests did not finish: no room on D: (312M free)`. Lượt đó
  không ghi gì là đạt hay đỏ, không tìm phiếu gây lỗi, không tính `main` là đỏ. Các phiếu giữ nguyên chỗ; chương trình gộp chờ, báo ở
  `status`, `gate status`, `vixtab wait` (`no-room …`), sự kiện `no-room`, thông báo trong VS Code, rồi tự chạy tiếp khi ổ có đủ chỗ.
  Phiếu tự nó làm đầy ổ dù lúc bắt đầu còn đủ chỗ thì không giữ chân phiếu khác: các phiếu của lô được kiểm thử riêng từng phiếu, sau các phiếu
  khác; phiếu làm đầy ổ khi chạy 1 mình được trả lại với lý do `no-room`. Nếu lúc đó có lượt nặng của nơi khác chạy cạnh trên cùng ổ thì phiếu
  được thử thêm 1 lần trước khi trả lại. Khi chưa có số đo của lô nào, các phiếu vẫn được kiểm thử riêng sau 2 lần đầy ổ liên tiếp, nhưng chưa phiếu nào
  bị trả lại: có 1 phiếu qua được thì mới biết 1 lô cần bao nhiêu chỗ; không phiếu nào qua được thì tất cả chờ gấp đôi chỗ trống.
  Cách nhận biết gồm 2 điều kiện cùng lúc: đầu ra có lỗi của hệ điều hành (`ENOSPC`, trên Windows là lỗi 112 và 39; kể cả cách ghi của git,
  SQLite, trình liên kết của Microsoft), và số đo cho thấy ổ thiếu chỗ trong lúc chạy. Khi chỉ có 1 trong 2 điều kiện thì không kết luận được:
  lượt có phiếu vẫn tính là đỏ, còn lượt chạy trên `main` không được tính là câu trả lời, nên không bỏ qua lỗi cho phiếu nào và không ghi `main` là đỏ. Lượt kiểm chứng `main` gặp ổ đầy
  thì chờ chỗ trống rồi chạy lại. Khi git hoặc chính chương trình gộp bị từ chối ghi tệp, chương trình gộp tự thử lại sau 1 giây, các lần sau
  cách nhau xa dần; worktree của phiếu mà git phải dừng giữa chừng được đưa về đúng nhánh, đúng nội dung cũ khi ổ có chỗ. Tệp mà phiên của phiếu
  đã sửa trong lúc đó được giữ nguyên: phiếu được trả lại, thông báo nêu tên tệp. Khi đó phiếu đã lên `main` được đánh dấu xong, phiếu bị trả lại
  được ghi đúng trạng thái trên bảng phiếu.
  Cách lấy lại chỗ: `vixtab worktree prune --build` (xem trước bằng `--dry-run`); khai `after` để `wt-merge` chỉ dựng phần cần dùng; tuỳ
  chọn của chính công cụ build, ví dụ `CARGO_INCREMENTAL=0`. Thư mục build đặt ngoài worktree và phần bên trong `wt-merge` do dự án tự
  dọn bằng lệnh của công cụ build. VixTab không tự xoá 1 phần thư mục build, vì không biết công cụ build còn cần phần nào.
- **Chạy trên Linux và Windows.** Một mã nguồn chung, phần riêng của từng hệ điều hành nằm trong 2 tệp nhỏ. Phát hành dạng một
  chương trình chứa sẵn runtime: máy người dùng không cần Bun, Node hay Python.

## Cài đặt và bắt đầu

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/install-dark.svg"><img src="docs/images/install.svg" alt="Cài VixTab, bấm Set up, bấm VixTab trên thanh trạng thái rồi gõ mục tiêu" width="100%"></picture>

1. **Cài extension:** trong VS Code tìm **VixTab** (`vixagent.vixtab`), hoặc tải tệp `.vsix` theo hệ điều hành ở trang
   [Releases](https://github.com/VixAgent/vixtab/releases). Extension Claude Code được cài kèm nếu máy chưa có. Tới bản 0.6.0,
   extension mang mã `phanthaitrung.vixtab`; bản mới tự gỡ bản cũ và nhắc tải lại những cửa sổ còn chạy bản cũ.
2. **Chọn phạm vi** ở thông báo cài đặt: **mọi dự án** (mặc định, phiên Claude Code nào trên máy cũng dùng được VixTab) hoặc
   **chỉ dự án được chọn** (chỉ repo nào bạn bấm VixTab mới có). Bước này chép chương trình `vixtab` vào `~/.vixtab/bin`, thêm
   vào PATH và cài 2 skill Claude Code `vixtab-orchestrate`, `vixtab-ticket` theo phạm vi đã chọn.
3. **Mở repo, bấm "VixTab"** ở thanh trạng thái: tab *Orchestrator* mở ra với `/vixtab-orchestrate` điền sẵn. Gõ mục tiêu rồi
   Enter.

**Bảng VixTab ở thanh bên trái.** Biểu tượng VixTab nằm trên thanh hoạt động (Activity Bar) bên trái VS Code, cạnh biểu tượng
của Claude Code. Bấm vào để mở bảng: nút *Start orchestrator*, dự án hiện tại đã dùng được VixTab chưa (chưa thì bấm một lần để
cài), danh sách phiếu kèm trạng thái (bấm để đọc phiếu), phiên bản, playground, doctor và cài đặt. Mục *Tabs* cho thấy mọi tab
Claude đang chạy trên máy theo từng cửa sổ VS Code (đang làm hay đang chờ và đã bao lâu, trạng thái phiếu, mô hình), cùng các
tab VixTab đã mở và đã đóng; trong terminal là lệnh `vixtab tabs`.

**Một dự án đã có VixTab chưa, bản nào?** Xem trên bảng VixTab, hoặc chạy `vixtab status` trong thư mục dự án (hoặc lệnh
*VixTab: Show status*). Lệnh cho biết các phiên Claude Code của dự án có dùng được VixTab không, và phiên bản của CLI, của
extension (đã cài, và bản mà từng cửa sổ đang chạy), của skill (mỗi tệp skill ghi số phiên bản đã cài nó), cùng bảng phiếu.

**Máy chạy không có VS Code.** `vixtab doctor --headless` và `vixtab status --headless` (tự chọn khi máy không cài VS Code) bỏ
các mục kiểm extension, tab và kiểm: CLI `claude` chạy được, đã đăng nhập (đọc được hạn mức), thư mục bảng phiếu và worktree
ghi được, `git fetch` từ remote được, kiểu trần bộ nhớ của `vixtab heavy`. Mã thoát 0 chỉ khi mọi mục đạt. `VIXTAB_CLAUDE_BIN`
có thể trỏ tới 1 wrapper chạy `claude` dưới user hệ điều hành khác (ví dụ `sudo -u`); doctor chạy thử và báo user đó.

**Chạy phiếu không cần VS Code.** `vixtab session open T-004 --headless` chạy `claude -p --output-format stream-json` ở chế
độ nền, trong thư mục dự án, với lời nhắc gồm dòng giao phiếu, nội dung phiếu và `--prompt` (nếu có). Lượt chạy qua cùng cổng
tài nguyên như tab, thêm trần `"headless": { "max": 2 }` trong `vixtab.config.json`. `--max-minutes N` dừng lượt chạy sau
N phút; `--model`, `--max-turns` được chuyển cho `claude`. Mỗi lượt chạy có số thứ tự riêng và lưu `pid`, `session_id`,
`stream.jsonl`, `stderr.log`, `exit` trong `<home>/headless/<mã phiếu>/<số lượt>/` (giữ 10 lượt gần nhất). `vixtab wait`
báo `exit <mã phiếu> <mã thoát>` khi lượt cuối kết thúc; `session list`, `session count`, `vixtab tabs` liệt kê các lượt
chạy. `vixtab session close <mã phiếu>` chỉ dừng đúng PID đã ghi (nhóm tiến trình trên Linux, job object trên Windows).

**Phiên headless hỏi rồi chạy tiếp với câu trả lời.** Phiên headless có biến `VIXTAB_HEADLESS=1`; skill `vixtab-ticket` cho
phiên kết thúc ngay sau `vixtab ticket ask` và sau `vixtab ticket hand-over`; phiếu bị trả lại thì phiên tự chạy tiếp với lý
do làm lời nhắc. `vixtab ticket answer <mã phiếu> "…"` ghi câu trả lời và, nếu phiên cuối của phiếu là phiên headless đã hỏi,
chạy tiếp phiên đó bằng `claude -p --resume <session id>` với câu trả lời làm lời nhắc: 1 lượt chạy mới, qua cùng cổng tài
nguyên (`--no-resume` chỉ ghi câu trả lời). `vixtab session resume <mã phiếu> [--prompt T]` chạy tiếp lượt cuối với lời nhắc
bất kỳ; `vixtab ticket claim <mã phiếu> --takeover` (không có `--as`) cũng chạy tiếp phiên headless thay vì chờ 1 phiên mới.
Khi tài khoản chạm hạn mức dùng, lượt chạy chờ như `vixtab usage wait` rồi tự chạy tiếp 1 lần; chạm hạn mức lần thứ 2 được báo
là `failed usage`.

**Chương trình chạy phiên tự merge.** Với `"headless": { "merge": "runner" }` (`VIXTAB_HEADLESS_MERGE`; mặc định `session`),
phiên headless chỉ commit và ghi Answer: `ticket hand-over`, `ticket merge`, `ticket done` từ chối chạy trong phiên đó (mã
thoát 2). Sau khi phiên kết thúc, chương trình đã mở phiên chạy `vixtab ticket finish <mã phiếu>` (không có các bước `tests`
thì thêm `-- <lệnh kiểm thử>`): `ticket merge` (bàn giao cho chương trình gộp rồi chờ; cùng cờ `--test-timeout`, `--no-heavy`,
`--full`), rồi `ticket done`. `--push-branch` chỉ push nhánh của phiếu lên remote, không merge vào main, rồi đánh dấu xong.
Kiểm thử đỏ: vẫn push nhánh để người xem, main và phiếu giữ nguyên (mã thoát 3); kiểm thử quá thời hạn cũng tính là đỏ
(`tests-failed`, `"timed_out": true`, thông báo bắt đầu bằng `Tests timed out`, mã thoát 3), kiểm thử hết bộ nhớ dưới trần `merge.mem` cũng vậy (`"out_of_memory": true`,
`Tests did not finish: out of memory`). Với `--push-branch`, kiểm thử gặp ổ đĩa đầy cũng vậy (`"no_room": true`). Xung đột rebase: worktree giữ
nguyên giữa chừng rebase để 1 phiên khác gỡ (mã thoát 4). `--json` in `{ result: merged | pushed | tests-failed | conflict,
id, branch, commits: [{ sha, title, files, added, deleted }] }`; khi merge, SHA là SHA trên main.

**Phiên điều phối không cần VS Code.** `vixtab orchestrator run --headless` giữ 1 phiên điều phối chạy lâu dài, không cần
VS Code, và chỉ tốn token khi có sự kiện. Lượt đầu chạy `claude -p` với skill `vixtab-orchestrate` (mục "Headless
orchestrator") và `--prompt` làm mục tiêu, hoặc nội dung của `--prompt-file`. Mỗi sự kiện sau đó là 1 lượt
`claude -p --resume <session id>` với sự kiện làm lời nhắc: 1 dòng trên stdin, sự kiện của `vixtab wait` cho các phiếu chưa
xong (`--wait`), hoặc 1 dòng của `vixtab events` (`--events`). Không có sự kiện thì không chạy lượt nào. Mỗi lượt in 1 dòng
JSON ra stdout (`seq`, `event`, `answer`, `kind`, `source`, `session_id`, `context_tokens`). Khi ngữ cảnh của phiên (đọc từ
transcript) chạm `--handover-at` (mặc định 120000 token), phiên viết ghi chú bàn giao và 1 phiên mới chạy tiếp từ ghi chú đó.
Không lượt nào bắt đầu khi tài khoản đã chạm hạn mức dùng; cổng tài nguyên đóng chỉ làm lượt chờ tối đa `--wait-gate` giây.
SIGTERM, SIGINT hoặc `vixtab orchestrator stop` dừng gọn: sự kiện của lượt đang dở được giữ lại, lần chạy sau tiếp tục cùng
phiên (`--new` mở phiên mới). `vixtab orchestrator status` cho biết phiên, số lượt và hàng đợi.

Phạm vi được lưu lại, nâng cấp không làm đổi. Đổi trong *Settings ▸ VixTab: Skills Scope* hoặc bằng
`vixtab skills scope global|project`. Ở cả hai phạm vi, skill điều phối không tự chạy chỉ vì gặp một từ chung chung như "điều phối":
Claude sẽ hỏi bạn có muốn dùng VixTab không.

Skill luôn thuộc đúng bản CLI đã cài, là bản mà skill gọi: bản dựng khác (extension khác phiên bản, bản đang thử) để
`~/.vixtab/bin/vixtab` tự cài skill của nó, không ghi skill của mình. `vixtab setup` đổi cả 2.

Lần đầu, phiên điều phối đề nghị tạo bảng phiếu (`vixtab init`): bảng phiếu riêng nằm cạnh repo, không commit gì vào dự án.
`vixtab init` ghi `setup` theo tệp khoá phụ thuộc ở gốc repo (`bun install --frozen-lockfile`, `npm ci`, `pnpm install
--frozen-lockfile`, `yarn install --frozen-lockfile`; không có tệp khoá thì để trống) và in ra; worktree không cần cài gói thì xoá trống `setup`. Nhận ra bun, vitest hoặc cargo thì ghi sẵn 1 bước `tests` vào cấu hình (bun, vitest kèm `"split": "auto"`) và in ra để
bạn kiểm tra; `vixtab doctor` gợi ý bước đó cho cấu hình đã có mà chưa có bước nào.
Không phải bấm cho phép tin cậy thư mục: repo đang mở trong VS Code, và VS Code đã tin cậy nó.

**Cần có:** VS Code 1.90 trở lên, extension Claude Code đã đăng nhập, git, một remote có nhánh `main` (repo trần cục bộ cũng
được). Linux x64/arm64 hoặc Windows 10/11 x64.

## Bảng phiếu nằm ở đâu

Bảng phiếu là repo git `<home>/board`, với `<home>` là thư mục `<repo>.vixtab` nằm cạnh repo (cùng chỗ với các worktree và
khoá; đổi bằng `VIXTAB_HOME`). Repo này có lịch sử riêng, không có remote, không thuộc dự án và không bao giờ được đẩy lên.
Cấu hình nằm cạnh nó, ở `<home>/vixtab.config.json`. `vixtab board path` in ra đường dẫn; muốn sao lưu thì chép thư mục đó.

Bảng phiếu do VixTab 0.7.0 trở về trước tạo nằm ở thư mục `tickets/` và tệp `vixtab.config.json` trên nhánh `main`, tức là
được công bố cùng mã. Bảng cũ vẫn chạy (kèm cảnh báo) cho tới khi bạn chuyển nó:

```bash
vixtab board migrate --dry-run   # xem trước sẽ chuyển gì, tới đâu
vixtab board migrate             # chép bảng vào <home>/board, rồi 1 commit trên main gỡ tickets/ và tệp cấu hình
```

Lệnh từ chối chạy khi còn phiếu ⏳ DOING hoặc ❓ ASK (`--force` để bỏ qua); `--keep-on-main` giữ bản cũ trên `main`; chạy lại
lần thứ 2 không thay đổi gì. Các tệp đã gỡ vẫn còn trong lịch sử git của remote: viết lại lịch sử đó hay không là quyết định của
bạn, VixTab không bao giờ tự làm.

## Thử trên playground

`vixtab playground create` tạo sân thử ở `~/vixtab-playground`: một origin trần cục bộ, một dự án "sổ công thức" nhỏ và 5 phiếu
mẫu. Sân thử không chạm tới GitHub hay repo thật.

| Mức | Thấy gì | Tốn token |
|---|---|---|
| `vixtab playground demo board` | 4 phiếu nhận cùng lúc, nhận trùng bị từ chối, dò chồng chéo, 3 phiếu merge cùng lúc, test đỏ bị chặn, sự kiện `rebase` và `ask`, `done` dừng tiến trình sót, chiếm lại khoá bỏ rơi, remote không có tệp nào của bảng phiếu | không |
| `vixtab playground demo tabs` | 3 tab Claude có nhãn mở ở các cột bên phải, chia đều, rồi đóng | không |
| `vixtab playground demo heavy` | 5 lượt nặng chia nhau 2 ô; lượt vượt trần bộ nhớ bị dừng | không |
| Mở `~/vixtab-playground/project`, bấm **VixTab**, gõ *do all tickets on the board* | điều phối thật: mỗi phiếu một tab, làm, gộp, hỏi, xong, tab tự đóng | ít |

## Tài liệu chi tiết

Bảng lệnh, cấu hình `vixtab.config.json`, cách hoạt động, khác biệt Linux và Windows, giới hạn và bảo mật: xem
[README tiếng Anh](README.md) và [xử lý sự cố](docs/troubleshooting.md).

## Giấy phép

[MIT](LICENSE) © phanthaitrung. VixTab là dự án độc lập, không liên kết với Anthropic.
