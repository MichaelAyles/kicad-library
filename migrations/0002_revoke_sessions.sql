-- Sign everyone out of a role change (admin granted or revoked) and when an
-- account's sign-in row is removed. The role is read on every request
-- anyway; this also ends sessions opened under the old role.
-- (Deleting a profile already deletes its sessions: ON DELETE CASCADE.)

CREATE TRIGGER users_auth_role_revokes_sessions
AFTER UPDATE OF role ON users_auth
WHEN NEW.role IS NOT OLD.role
BEGIN
  DELETE FROM sessions WHERE user_id = NEW.user_id;
END;

CREATE TRIGGER users_auth_delete_revokes_sessions
AFTER DELETE ON users_auth
BEGIN
  DELETE FROM sessions WHERE user_id = OLD.user_id;
END;
