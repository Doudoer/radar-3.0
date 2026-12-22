-- Migration 055: calendario oficial de feriados NC 2027 proporcionado por operaciones.
-- Reemplaza únicamente los feriados estimados de 2027 que no forman parte de la lista oficial.

DELETE FROM business_holidays
WHERE location = 'NC'
  AND holiday_date IN ('2027-02-15', '2027-06-18', '2027-10-11');

INSERT INTO business_holidays (holiday_date, location, name, notes) VALUES
('2027-01-01', 'NC', 'Año Nuevo', 'Feriado oficial'),
('2027-01-18', 'NC', 'Natalicio de Martin Luther King Jr.', 'Feriado oficial'),
('2027-03-26', 'NC', 'Viernes Santo', 'Feriado oficial'),
('2027-05-31', 'NC', 'Día de los Caídos (Memorial Day)', 'Feriado oficial'),
('2027-07-05', 'NC', 'Día de la Independencia (observado)', 'Feriado oficial'),
('2027-09-06', 'NC', 'Día del Trabajo (Labor Day)', 'Feriado oficial'),
('2027-11-11', 'NC', 'Día de los Veteranos', 'Feriado oficial'),
('2027-11-25', 'NC', 'Acción de Gracias', 'Feriado oficial'),
('2027-11-26', 'NC', 'Día después de Acción de Gracias', 'Feriado oficial'),
('2027-12-24', 'NC', 'Navidad / feriado navideño', 'Feriado oficial'),
('2027-12-25', 'NC', 'Navidad', 'Feriado oficial'),
('2027-12-31', 'NC', 'Fin de año', 'Feriado oficial')
ON DUPLICATE KEY UPDATE
  name = VALUES(name),
  notes = VALUES(notes);
