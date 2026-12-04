ALTER TABLE users MODIFY COLUMN pbx_extension VARCHAR(120) NULL;

UPDATE users
SET pbx_extension = '202, 302, 401, 1000'
WHERE LOWER(name) LIKE '%darrel%'
  AND deleted_at IS NULL;

UPDATE users
SET pbx_extension = '301'
WHERE LOWER(name) LIKE '%moises%'
  AND deleted_at IS NULL
  AND (pbx_extension IS NULL OR TRIM(pbx_extension) = '' OR TRIM(pbx_extension) = '301');
