-- Recipe import review fixes: count transcription attempts that found no
-- provider, so a reel whose only source is speech stops waiting after a few
-- tries and asks for the text. recipe_import_detail.transcript NULL means
-- transcription isn't settled yet; '' means tried, no speech.

-- +goose Up
ALTER TABLE recipe_import_detail ADD COLUMN transcribe_tries int NOT NULL DEFAULT 0;

-- +goose Down
ALTER TABLE recipe_import_detail DROP COLUMN transcribe_tries;
