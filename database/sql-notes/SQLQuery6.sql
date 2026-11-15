SELECT DB_NAME() AS CurrentDatabase;

SELECT
    t.name AS TableName
FROM sys.tables AS t
ORDER BY t.name;

SELECT
    c.name AS ColumnName
FROM sys.columns AS c
WHERE c.object_id = OBJECT_ID(N'dbo.users')
ORDER BY c.column_id;

SELECT
    name AS ConstraintName
FROM sys.check_constraints
WHERE parent_object_id = OBJECT_ID(N'dbo.users')
ORDER BY name;
