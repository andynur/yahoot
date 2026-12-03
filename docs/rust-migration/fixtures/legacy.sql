-- Synthetic rows for the schema before 002_public_results.sql.
insert into teachers (id, email, password_hash, created_at) values
  ('10000000-0000-4000-8000-000000000001', 'teacher@example.test', 'fixture-password-placeholder', '2024-01-01T08:00:00.000Z'),
  ('10000000-0000-4000-8000-000000000002', 'other@example.test', 'fixture-password-placeholder', '2024-01-01T08:00:00.000Z');

insert into quizzes (id, teacher_id, title, created_at, updated_at) values
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
   'Fixture Quiz', '2024-01-01T08:00:00.000Z', '2024-01-01T08:00:00.000Z');

insert into questions
  (id, quiz_id, position, prompt, media, choices, correct_index, time_limit_seconds, max_points)
values
  ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001',
   0, 'Which shape has three sides?', '{"kind":"image","url":"/uploads/fixture.gif"}',
   '["Triangle","Square"]', 0, 5, 1000);

insert into game_sessions (id, quiz_id, host_teacher_id, pin, status, created_at, ended_at) values
  ('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001',
   '10000000-0000-4000-8000-000000000001', '123456', 'ended',
   '2024-01-01T08:01:00.000Z', '2024-01-01T08:02:00.000Z');

insert into game_results
  (id, session_id, player_id, nickname, final_score, final_rank, correct_count, answers)
values
  ('50000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001',
   '60000000-0000-4000-8000-000000000001', 'Alex', 750, 1, 1,
   '[{"questionId":"30000000-0000-4000-8000-000000000001","choiceIndex":0,"correct":true,"points":750}]'),
  ('50000000-0000-4000-8000-000000000002', '40000000-0000-4000-8000-000000000001',
   '60000000-0000-4000-8000-000000000002', 'Blair', 0, 2, 0,
   '[{"questionId":"30000000-0000-4000-8000-000000000001","choiceIndex":1,"correct":false,"points":0}]');
