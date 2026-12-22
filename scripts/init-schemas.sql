-- Schema per Service: Har bir microservice uchun alohida schema
-- Bu script PostgreSQL server boshlanganda bir marta ishga tushiriladi

CREATE SCHEMA IF NOT EXISTS identity_schema;
CREATE SCHEMA IF NOT EXISTS order_schema;
CREATE SCHEMA IF NOT EXISTS catalog_schema;
CREATE SCHEMA IF NOT EXISTS logistics_schema;
CREATE SCHEMA IF NOT EXISTS finance_schema;
CREATE SCHEMA IF NOT EXISTS notification_schema;
CREATE SCHEMA IF NOT EXISTS integration_schema;
CREATE SCHEMA IF NOT EXISTS branch_schema;
CREATE SCHEMA IF NOT EXISTS investor_schema;
CREATE SCHEMA IF NOT EXISTS c2c_schema;
CREATE SCHEMA IF NOT EXISTS search_schema;
CREATE SCHEMA IF NOT EXISTS ai_schema;
CREATE SCHEMA IF NOT EXISTS file_schema;
-- Elchi Tezkor (BE-01): dispatch-service sxemasi (jadvallar keyingi epikda).
CREATE SCHEMA IF NOT EXISTS dispatch_schema;
