-- Every entity carries a group named after itself, so an unlock that names a
-- group and an unlock that names one entity are the same request.
UPDATE `entities`
SET `groups` = json_insert(`groups`, '$[#]', `name`)
WHERE NOT EXISTS (
    SELECT 1 FROM json_each(`entities`.`groups`) WHERE `json_each`.`value` = `entities`.`name`
);
