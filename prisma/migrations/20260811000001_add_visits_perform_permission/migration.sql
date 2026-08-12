-- Add inspector permission for field visit execution
INSERT INTO "Permission" ("action", "resource", "operation", "created_at", "updated_at")
VALUES ('visits:perform', 'visits', 'perform', NOW(), NOW());

-- Assign visits:perform to every role that already has visits:update (mobile inspectors)
INSERT INTO "_RolePermissions" ("A", "B")
SELECT p_new.id, rp."B"
FROM "_RolePermissions" rp
JOIN "Permission" p_upd ON p_upd.id = rp."A" AND p_upd.action = 'visits:update'
CROSS JOIN "Permission" p_new ON p_new.action = 'visits:perform'
ON CONFLICT DO NOTHING;
