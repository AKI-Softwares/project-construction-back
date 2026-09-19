-- Add granular permission for non-admin access to /analytics (Relatórios) endpoints.
-- Routes still bypass for isCompanyAdmin/isPlatformAdmin; this lets company admins
-- grant report access to specific roles without granting full admin rights.
INSERT INTO "Permission" ("action", "resource", "operation", "created_at", "updated_at")
VALUES ('reports:read', 'reports', 'read', NOW(), NOW())
ON CONFLICT DO NOTHING;
