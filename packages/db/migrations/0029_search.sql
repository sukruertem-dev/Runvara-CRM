-- P11a (docs/p11-plan.md §1): global search. Every searchable table gets a stored `fts` vector and a trigram index on
-- its folded name. Folding (`app.search_fold`) maps Turkish letters to their plain forms and lower-cases, so
-- "sirket" finds "ŞİRKET" whatever the database collation; the vector also holds Turkish and English stems of the
-- original text.

CREATE FUNCTION app.search_fold(p text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT lower(translate(p, 'İIıŞşĞğÜüÖöÇçÂâÎîÛû', 'iiissgguuooccaaiiuu'))
$$;
GRANT EXECUTE ON FUNCTION app.search_fold(text) TO flexa_app;

-- Name weighs most (A), the rest (C); plus stems in both languages.
CREATE FUNCTION app.search_vector(p_name text, p_body text) RETURNS tsvector
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT setweight(to_tsvector('simple', app.search_fold(coalesce(p_name, ''))), 'A')
      || setweight(to_tsvector('simple', app.search_fold(coalesce(p_body, ''))), 'C')
      || setweight(to_tsvector('turkish', coalesce(p_name, '') || ' ' || coalesce(p_body, '')), 'B')
      || setweight(to_tsvector('english', coalesce(p_name, '') || ' ' || coalesce(p_body, '')), 'B')
$$;
GRANT EXECUTE ON FUNCTION app.search_vector(text, text) TO flexa_app;

ALTER TABLE tasks ADD COLUMN fts tsvector GENERATED ALWAYS AS (app.search_vector(title, left(description_text, 20000))) STORED;
CREATE INDEX tasks_fts ON tasks USING gin (fts);
CREATE INDEX tasks_title_fold_trgm ON tasks USING gin (app.search_fold(title) gin_trgm_ops);

-- A generated column cannot use another one (full_name): the name is built from its parts.
ALTER TABLE contacts ADD COLUMN fts tsvector GENERATED ALWAYS AS (app.search_vector(btrim(first_name || ' ' || last_name), coalesce(title, '') || ' ' || left(coalesce(description_text, ''), 20000))) STORED;
CREATE INDEX contacts_fts ON contacts USING gin (fts);
CREATE INDEX contacts_name_fold_trgm ON contacts USING gin (app.search_fold(full_name) gin_trgm_ops);

ALTER TABLE accounts ADD COLUMN fts tsvector GENERATED ALWAYS AS (app.search_vector(name, coalesce(domain::text, '') || ' ' || coalesce(industry, '') || ' ' || left(coalesce(description_text, ''), 20000))) STORED;
CREATE INDEX accounts_fts ON accounts USING gin (fts);
CREATE INDEX accounts_name_fold_trgm ON accounts USING gin (app.search_fold(name) gin_trgm_ops);

ALTER TABLE leads ADD COLUMN fts tsvector GENERATED ALWAYS AS (app.search_vector(btrim(first_name || ' ' || last_name) || ' ' || coalesce(company, ''), coalesce(title, '') || ' ' || left(coalesce(description_text, ''), 20000))) STORED;
CREATE INDEX leads_fts ON leads USING gin (fts);
CREATE INDEX leads_name_fold_trgm ON leads USING gin (app.search_fold(full_name || ' ' || coalesce(company, '')) gin_trgm_ops);

ALTER TABLE opportunities ADD COLUMN fts tsvector GENERATED ALWAYS AS (app.search_vector(name, left(description_text, 20000))) STORED;
CREATE INDEX opportunities_fts ON opportunities USING gin (fts);
CREATE INDEX opportunities_name_fold_trgm ON opportunities USING gin (app.search_fold(name) gin_trgm_ops);

ALTER TABLE cases ADD COLUMN fts tsvector GENERATED ALWAYS AS (app.search_vector(subject, left(description_text, 20000))) STORED;
CREATE INDEX cases_fts ON cases USING gin (fts);
CREATE INDEX cases_subject_fold_trgm ON cases USING gin (app.search_fold(subject) gin_trgm_ops);

-- E-mail and phone values are found exactly (lower-cased e-mail, E.164 phone).
CREATE INDEX contact_points_value_lower ON contact_points (tenant_id, lower(value));
