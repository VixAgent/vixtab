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
worktree git riêng và vào nhánh `main` qua hàng đợi gộp có chạy test.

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
- **Song song không xung đột.** Khoá nguyên tử, mỗi phiếu một worktree và một nhánh, hàng đợi gộp tuần tự (phiếu ngắn trước,
  phiếu chờ lâu không bị vượt mãi): rebase, chạy test, rồi mới đẩy; trạng thái ✅ DONE chỉ được ghi sau khi mã đã lên `main`. Test đỏ không bao giờ vào
  `main`. Phiếu giữ được mã và nhánh do hệ thống khác đặt (`ticket new … --id JOB-12`, `ticket claim JOB-12 --branch job/abc-12
  --from origin/dev`).
- **Kiểm thử song song, chỉ giữ khoá khi đẩy.** Khi có lệnh kiểm thử, `ticket merge` (và `ticket finish`) fetch, rebase lên
  `main` rồi chạy kiểm thử **ngoài** khoá `merge-main` (giai đoạn `pre`): nhiều phiếu kiểm thử cùng lúc, kết quả đỏ không phải
  xếp hàng. Sau đó lệnh xếp hàng lấy khoá và fetch lại: `main` vẫn là commit vừa kiểm thử và nhánh không đổi thì đẩy ngay;
  ngược lại thì rebase lên `main` mới và kiểm thử lại trong khoá (giai đoạn `locked`). Commit được đẩy luôn đã qua kiểm thử
  trên đúng `main` mà nó vào. `--no-pre` (hoặc `"merge": { "pre": false }`) giữ 1 giai đoạn trong khoá như trước. Lệnh kiểm
  thử nhận `VIXTAB_PHASE` (`pre` hoặc `locked`), `VIXTAB_BASE` (commit `main` vừa rebase lên), `VIXTAB_TESTED` (commit đã
  qua `pre`; chỉ có khi kiểm thử lại trong khoá) và `VIXTAB_CHANGED_FILES` (tệp liệt kê các tệp phiếu thay đổi so với
  `VIXTAB_BASE`, mỗi dòng 1 tệp, gồm cả tệp bị xoá và đổi tên; tệp này nằm trong thư mục git của worktree), để cổng kiểm thử
  của dự án bỏ qua phần phiếu không chạm tới.
- **Phiếu merge ngắn không chờ sau phiếu dài; không phiếu nào chờ mãi.** Hàng chờ khoá `merge-main` xếp theo thời gian giữ
  khoá mà mỗi lần merge dự kiến: bằng thời gian giai đoạn `pre` đã chạy, hoặc bằng thời lượng mà lệnh kiểm thử tự khai
  trong lượt `pre`: ghi `15`, `15s` hay `2m` vào tệp mà biến `VIXTAB_LOCKED_ESTIMATE` chỉ tới (phiếu chỉ sửa tài liệu có lượt
  kiểm thử lại trong khoá chỉ mất vài giây thì khai như vậy, dù lượt `pre` đầy đủ chạy lâu); không có giai đoạn `pre`
  thì lấy trung vị các lượt gần đây; không có lệnh kiểm thử thì 10 giây. Khi `main` vẫn là commit mà kiểm thử của 1 lần merge
  đã đạt trên đó, lần merge ấy chỉ cần đẩy, không phải kiểm thử lại; trong các lần merge như vậy, lần nào tiết kiệm được lượt
  kiểm thử lại dài nhất thì đi trước (chỉ 1 lần được lượt đó, vì lần đẩy của nó làm `main` đổi). Mọi lần merge đang chờ đều xếp
  hàng theo `main` hiện tại, nên 1 lần đẩy làm hàng chờ xếp lại ngay. Lượt ngắn đi trước, trừ khi 1 lần merge đã chờ quá
  `merge.aging` (mặc định `2`) × trung vị các lượt giữ khoá gần đây (ít nhất 1 phút; khi chưa có số đo thì coi trung vị là
  5 phút): từ đó không lần merge nào vượt được nó nữa. Lần merge đang chờ in vị trí, ví dụ `== Waiting for the merge lock
  "merge-main": 3 of 5 in line, expected wait ~4m10s; this merge expects 15s; holder: …`, in lại khi vị trí đổi; khi lấy được
  khoá thì in các lần merge đến sau đã vượt nó và lý do. `vixtab session queue` cho xem người giữ khoá và cả hàng chờ theo thứ
  tự, kèm thời gian dự kiến, thời gian đã chờ và thời gian còn phải chờ của từng lần merge. `"merge": { "shortFirst": false }`
  giữ thứ tự đến trước, gộp trước.
- **Xung đột lộ ra khi đang chờ, không phải khi tới đầu hàng.** Trong lúc chờ, mỗi khi `main` đổi (lần đẩy từ chính repo này
  cập nhật nhánh theo dõi remote; cứ 60 giây fetch 1 lần để thấy lần đẩy từ nơi khác, trừ khi đang đứng đầu hàng) và ngay trước
  khi lấy khoá, `git merge-tree --write-tree` so nhánh của phiếu với `main` mới. Có xung đột thì rời hàng ngay, không lấy khoá,
  rồi rebase và dừng như trước: mã thoát 4, worktree dừng giữa chừng rebase, sự kiện `failed` có lý do `conflict` và danh sách
  tệp xung đột (`files`). Gỡ xung đột xong, chạy lại `merge` trong vòng 30 phút thì phiếu giữ vị trí cũ trong hàng, vì nó chưa
  dùng khoá. `"merge": { "watchConflicts": false }` tắt việc theo dõi này (cần git 2.38 trở lên). Sự kiện `merged`, `failed`
  có thêm `queue`: vị trí và độ dài hàng lúc vào (`position`, `waiting`), thời gian dự kiến (`expectSec`), ngưỡng chờ
  (`agingSec`), `order`, `keptPlace`, các lần merge đã vượt và lý do (`overtaken`), `left: "conflict"` khi rời hàng sớm.
- **Kiểm thử treo không giữ hàng đợi.** Mỗi lượt kiểm thử bị dừng sau `merge.testTimeout` (mặc định `30m`; nhận `45m`, `2h`,
  `900s`, số giây, `0` = không giới hạn; `VIXTAB_MERGE_TEST_TIMEOUT`, `--test-timeout <thời lượng>`), cùng mọi tiến trình nó
  đã mở (`taskkill /T /F` trên Windows; nơi khác: cả nhóm tiến trình, SIGTERM rồi SIGKILL sau 5 giây). Lệnh merge in
  `Tests timed out after 30m (pre) — NOT pushed to main.`, nhả khoá, không đẩy gì và thoát với mã 124. Cuối mỗi lần merge có
  1 dòng thời gian từng bước, ví dụ `merge timings: wait-slot 1m10s, tests-pre 12m04s, wait-lock 3m12s, tests-locked skipped
  (main unchanged), push 4s, total 16m32s` (`tests-pre`: giai đoạn trước khoá, gồm cả fetch và rebase; `wait-slot`: thời gian
  chờ ô nặng); sự kiện `merged`, `failed` ghi cùng các số này, tính bằng giây (`timings`, có `waitSlot`).
- **Nhiều phiếu merge cùng lúc không làm quá tải máy.** Mỗi lượt kiểm thử của merge (cả 2 giai đoạn, cả `ticket finish`) chờ 1
  ô nặng của máy, dùng chung với `vixtab heavy` và mọi dự án khác, rồi giữ ô tới khi lượt kiểm thử kết thúc (đạt, đỏ hay quá
  giờ). Khi phải chờ, lệnh in 1 dòng nêu lý do (hết ô, RAM, CPU). Giai đoạn `pre` chờ ngoài mọi khoá. Giai đoạn `locked` là
  đường găng của dự án: khi đang giữ `merge-main` nó không chờ ô, mà lấy ngay 1 ô dành riêng (`heavy-locked-<n>`, ngoài các ô
  dùng chung; `"merge": { "lockedSlot": false }`: chờ ô dùng chung trong khi giữ khoá và in rõ điều đó), và chạy kiểm thử ở mức
  ưu tiên CPU bình thường (`"merge": { "lockedPriority": "low" }` giữ mức thấp). Giai đoạn `pre` chạy ở mức ưu tiên CPU
  thấp. Kiểm thử mặc định không giới hạn bộ nhớ (cổng
  kiểm thử đã đạt trước đây không được đỏ vì giới hạn mới); `"merge": { "mem": "8G" }` đặt giới hạn theo cơ chế của
  `heavy.cap`, hạn giờ kiểm thử vẫn dừng toàn bộ lượt chạy. `--no-heavy`, `"merge": { "heavy": false }` hoặc
  `VIXTAB_MERGE_HEAVY=0` cho chạy ngay. Không bọc `ticket merge` trong `vixtab heavy`; `vixtab heavy` hay merge chạy bên trong
  1 lượt đang giữ ô (biến `VIXTAB_HEAVY_SLOT` ghi tên ô) không lấy thêm ô thứ 2.
- **Lỗi mạng được báo rõ.** Fetch và push được thử lại 3 lần (sau 1, 2, 4 giây) khi không tới được remote; vẫn lỗi thì
  `ticket merge` in lệnh git và thông báo của git, nhả khoá, không đẩy gì và thoát với mã 9. `ticket done` từ chối (mã thoát 2)
  khi nhánh của phiếu còn commit chưa có trên `main`, thoát với mã 9 khi không fetch được `main`; `done --force` vẫn đánh dấu
  xong, không đẩy, giữ lại nhánh.
- **Bảng phiếu riêng trên máy.** Phiếu, câu hỏi và câu trả lời nằm trong một repo git trên máy bạn, cạnh dự án, không bao giờ
  được đẩy lên: remote chỉ nhận mã.
- **Các phiên chờ nhau theo ràng buộc, chỉ khi thật cần.** Mặc định các phiếu chạy song song, và phiên đang chờ không tốn token.
  Phiếu tạo với `--after T-003` không nhận được trước khi T-003 xong (`claim` từ chối, mã 8). `vixtab ticket ready` liệt kê các
  phiếu chạy được ngay. T-003 vừa xong thì phiên điều phối được đánh thức với sự kiện `ready T-005` và mở phiếu đó. Phiên có câu hỏi
  thì chờ câu trả lời. Hai phiếu sửa chung một tệp vẫn chạy song song: khi phiếu đầu đã gộp, phiếu sau được báo rebase rồi chạy
  lại test. Máy hết chỗ thì phiếu xếp hàng, mở khi có phiên đóng (`--wait-gate`: lệnh mở tự chờ cổng mở). Phiên điều phối mở mọi
  phiếu sẵn sàng bằng 1 lệnh (`vixtab session open T-001 T-002 …`). Mỗi cửa sổ tự ghi số tab của nó ra tệp, nên VixTab không phải
  hỏi cửa sổ nào; các lệnh mở của 1 dự án chỉ chờ nhau vài giây lúc kiểm cổng
  tài nguyên, theo thứ tự đến (`vixtab session queue` cho xem hàng chờ mở phiên và hàng chờ merge). Một phiên phiếu cũng có thể tự chờ phiếu khác
  (`vixtab wait --as T-005 T-003`).
- **Sự kiện máy đọc được.** Mỗi thay đổi của phiếu hoặc phiên ghi thêm 1 dòng JSON vào `<home>/events.jsonl`
  (`claimed`, `session_started`, `ask`, `answered`, `merged`, `pushed`, `done`, `failed`, `exit`, `released`), với `seq`
  tăng đều từng 1 kể cả khi nhiều tiến trình cùng ghi. Chương trình báo tiến độ sang hệ thống khác đọc tệp này bằng
  `vixtab events --since <seq> --follow --json` thay vì đọc markdown của bảng phiếu. Tệp xoay vòng ở 10 MB, giữ 1 tệp cũ.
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
phiên kết thúc ngay sau `vixtab ticket ask`. `vixtab ticket answer <mã phiếu> "…"` ghi câu trả lời và, nếu phiên cuối của
phiếu là phiên headless đã hỏi, chạy tiếp phiên đó bằng `claude -p --resume <session id>` với câu trả lời làm lời nhắc: 1 lượt chạy
mới, qua cùng cổng tài nguyên (`--no-resume` chỉ ghi câu trả lời). `vixtab session resume <mã phiếu> [--prompt T]` chạy tiếp
lượt cuối với lời nhắc bất kỳ; `vixtab ticket claim <mã phiếu> --takeover` (không có `--as`) cũng chạy tiếp phiên headless
thay vì chờ 1 phiên mới. Khi tài khoản chạm hạn mức dùng, lượt chạy chờ như `vixtab usage wait` rồi tự chạy tiếp 1 lần; chạm
hạn mức lần thứ 2 được báo là `failed usage`.

**Chương trình chạy phiên tự merge.** Với `"headless": { "merge": "runner" }` (`VIXTAB_HEADLESS_MERGE`; mặc định `session`),
phiên headless chỉ commit và ghi Answer: `ticket merge`, `ticket done` từ chối chạy trong phiên đó (mã thoát 2). Sau khi phiên
kết thúc, chương trình đã mở phiên chạy `vixtab ticket finish <mã phiếu> -- <lệnh kiểm thử>`: các bước của `ticket merge`
(rebase lên main, kiểm thử sau rebase, push; cùng cờ `--no-pre`, `--test-timeout`), rồi các bước của `ticket done`. `--push-branch` chỉ push nhánh của phiếu lên
remote, không merge vào main, rồi đánh dấu xong. Kiểm thử đỏ: vẫn push nhánh để người xem, main và phiếu giữ nguyên (mã thoát
3); kiểm thử quá thời hạn cũng tính là đỏ (`tests-failed`, `"timed_out": true`, thông báo bắt đầu bằng `Tests timed out`,
mã thoát 3). Xung đột rebase: worktree giữ nguyên giữa chừng rebase để 1 phiên khác gỡ (mã thoát 4). `--json` in
`{ result: merged | pushed | tests-failed | conflict, id, branch, commits: [{ sha, title, files, added, deleted }] }`; khi
merge, SHA là SHA trên main.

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

Lần đầu, phiên điều phối đề nghị tạo bảng phiếu (`vixtab init`): bảng phiếu riêng nằm cạnh repo, không commit gì vào dự án.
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
| `vixtab playground demo board` | 4 phiếu nhận cùng lúc, nhận trùng bị từ chối, dò chồng chéo, hàng đợi gộp, test đỏ bị chặn, sự kiện `rebase` và `ask`, `done` dừng tiến trình sót, chiếm lại khoá bỏ rơi, remote không có tệp nào của bảng phiếu | không |
| `vixtab playground demo tabs` | 3 tab Claude có nhãn mở ở các cột bên phải, chia đều, rồi đóng | không |
| `vixtab playground demo heavy` | 5 lượt nặng chia nhau 2 ô; lượt vượt trần bộ nhớ bị dừng | không |
| Mở `~/vixtab-playground/project`, bấm **VixTab**, gõ *do all tickets on the board* | điều phối thật: mỗi phiếu một tab, làm, gộp, hỏi, xong, tab tự đóng | ít |

## Tài liệu chi tiết

Bảng lệnh, cấu hình `vixtab.config.json`, cách hoạt động, khác biệt Linux và Windows, giới hạn và bảo mật: xem
[README tiếng Anh](README.md) và [xử lý sự cố](docs/troubleshooting.md).

## Giấy phép

[MIT](LICENSE) © phanthaitrung. VixTab là dự án độc lập, không liên kết với Anthropic.
