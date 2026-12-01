"use strict";

/**
 * Lễ tân (R5) không còn quyền queue:emergency: phân loại khẩn cấp là việc của bác sĩ/điều dưỡng (R2, R6).
 * rbacService chỉ CẤP quyền mới chứ không thu hồi, nên DB đã seed trước đó cần migration này để gỡ cấp phát mặc định cũ.
 * Chỉ gỡ đúng một dòng (R5, queue:emergency); quyền do quản trị viên tự cấp cho vai trò khác không bị đụng tới.
 */
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query("DELETE FROM rbac_role_permissions WHERE role_code = 'R5' AND permission_code = 'queue:emergency'");
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(
      "INSERT IGNORE INTO rbac_role_permissions (role_code, permission_code) SELECT 'R5', 'queue:emergency' FROM DUAL WHERE EXISTS (SELECT 1 FROM rbac_roles WHERE code = 'R5') AND EXISTS (SELECT 1 FROM rbac_permissions WHERE code = 'queue:emergency')"
    );
  },
};
