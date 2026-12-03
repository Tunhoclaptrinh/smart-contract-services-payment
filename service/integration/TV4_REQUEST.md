# Yêu cầu phối hợp TV4 — 03/12/2026

Trạng thái: **bản soạn để người phụ trách TV5 gửi; chưa gửi thay người dùng**.

TV4 ơi, mình đã cập nhật Execution main `afe3001`, Decision main `f4b4188` và Payment main
`25e66ba`. Payment đã chuẩn bị adapter GET kết quả Decision. Nhờ bạn chốt các mục sau để mở S4:

1. ID mốc nhập mới hiện là `<contractId>:<sequence>` (contract-imports.service.ts), còn demo dùng
   `MS041x`. Xác nhận `milestone.id` được giữ nguyên khi gửi facts.milestone.id tới Decision,
   trả cho web và lập lệnh. Cho mình response thực tế của cả mốc nhập mới và demo, giới hạn ID.
2. `GET /executions/summary` có trên nhánh/PR nào? Main hiện chưa có. Cho mình OpenAPI và ví dụ.
3. `GET /milestones/{id}/payment-eligibility` hiện chỉ trả milestoneId, contractId, status, eligible.
   Endpoint nào xác nhận buyerId, thành viên và vai trò được phép lập lệnh? Có thể lấy qua
   GET /executions/{contractId} nhưng cần chốt cùng version/reservation để tránh dữ liệu đổi giữa bước.
4. Cần hợp đồng API khóa mốc/chuyển PAYMENT_REQUESTED: method, path, body, quyền, response,
   reservation ID/version, idempotency key, điều kiện trạng thái và lỗi. GET eligibility chưa khóa mốc.
5. Cần evaluationId được ghim khi khóa. Decision GET trả bản mới nhất theo tổ chức và không có
   endpoint đọc theo evaluationId; nếu ID đổi giữa các bước, Payment sẽ từ chối DECISION_CHANGED.
6. API mở khóa/bù trừ khi tạo lệnh thất bại rõ ràng là gì? Khi timeout không biết đã khóa chưa,
   tra cứu reservation thế nào, retry cùng key thế nào, tránh mở khóa reservation của lệnh khác?
7. Trong thời gian khóa, có chặn evidence, approval, dispute và chấm lại làm thay đổi quyết định không?
   Sau commit Payment, chốt reservation qua API hay sự kiện nào, và xử lý trường hợp phát lại ra sao?
8. Execution gọi POST /evaluations dưới token tổ chức nào? Decision GET giới hạn tổ chức lưu;
   Payment dùng token người duyệt bên mua, cần đọc được cùng evaluationId. Không tự dùng token service.
9. Xác nhận quyền payments:transfer cho thao tác Execution, yêu cầu membership với finance và
   ADMIN_AUDITOR; số chi 0 có được phép không? Điểm thuộc ma trận chung thì ghi để nhóm trưởng chốt.
10. Gửi OpenAPI, commit/PR triển khai và request/response thực tế; thống nhất kịch bản qua gateway
    cho RELEASE/PENALTY, HOLD, sai tổ chức, gọi trùng, timeout và bù trừ.

Mình giữ MILESTONE_ID_VERIFIED=false và chưa mở tạo lệnh cho tới khi có hợp đồng cùng bằng chứng.
Không yêu cầu làm lại Decision Engine. Phần Payment/adapter độc lập mình tiếp tục làm.
