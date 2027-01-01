-- Phase 3 Additive Migration: Standard FreeRADIUS 3.x PostgreSQL AAA & Accounting Tables
-- Matches FreeRADIUS rlm_sql_postgresql table/column names verbatim without modifying existing tables.

CREATE TABLE "nas" (
    "id" SERIAL NOT NULL,
    "nasname" VARCHAR(128) NOT NULL,
    "shortname" VARCHAR(32),
    "type" VARCHAR(30) NOT NULL DEFAULT 'other',
    "ports" INTEGER,
    "secret" VARCHAR(60) NOT NULL,
    "server" VARCHAR(64),
    "community" VARCHAR(50),
    "description" VARCHAR(200),
    CONSTRAINT "nas_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "radcheck" (
    "id" SERIAL NOT NULL,
    "username" VARCHAR(64) NOT NULL DEFAULT '',
    "attribute" VARCHAR(64) NOT NULL DEFAULT '',
    "op" VARCHAR(2) NOT NULL DEFAULT '==',
    "value" VARCHAR(253) NOT NULL DEFAULT '',
    CONSTRAINT "radcheck_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "radreply" (
    "id" SERIAL NOT NULL,
    "username" VARCHAR(64) NOT NULL DEFAULT '',
    "attribute" VARCHAR(64) NOT NULL DEFAULT '',
    "op" VARCHAR(2) NOT NULL DEFAULT '=',
    "value" VARCHAR(253) NOT NULL DEFAULT '',
    CONSTRAINT "radreply_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "radusergroup" (
    "id" SERIAL NOT NULL,
    "username" VARCHAR(64) NOT NULL DEFAULT '',
    "groupname" VARCHAR(64) NOT NULL DEFAULT '',
    "priority" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "radusergroup_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "radgroupcheck" (
    "id" SERIAL NOT NULL,
    "groupname" VARCHAR(64) NOT NULL DEFAULT '',
    "attribute" VARCHAR(64) NOT NULL DEFAULT '',
    "op" VARCHAR(2) NOT NULL DEFAULT '==',
    "value" VARCHAR(253) NOT NULL DEFAULT '',
    CONSTRAINT "radgroupcheck_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "radgroupreply" (
    "id" SERIAL NOT NULL,
    "groupname" VARCHAR(64) NOT NULL DEFAULT '',
    "attribute" VARCHAR(64) NOT NULL DEFAULT '',
    "op" VARCHAR(2) NOT NULL DEFAULT '=',
    "value" VARCHAR(253) NOT NULL DEFAULT '',
    CONSTRAINT "radgroupreply_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "radacct" (
    "radacctid" BIGSERIAL NOT NULL,
    "acctsessionid" VARCHAR(64) NOT NULL,
    "acctuniqueid" VARCHAR(32) NOT NULL,
    "username" VARCHAR(64),
    "realm" VARCHAR(64),
    "nasipaddress" VARCHAR(45) NOT NULL,
    "nasportid" VARCHAR(32),
    "nasporttype" VARCHAR(32),
    "acctstarttime" TIMESTAMP(3),
    "acctupdatetime" TIMESTAMP(3),
    "acctstoptime" TIMESTAMP(3),
    "acctinterval" BIGINT,
    "acctsessiontime" BIGINT,
    "acctauthentic" VARCHAR(32),
    "connectinfo_start" VARCHAR(128),
    "connectinfo_stop" VARCHAR(128),
    "acctinputoctets" BIGINT,
    "acctoutputoctets" BIGINT,
    "calledstationid" VARCHAR(50),
    "callingstationid" VARCHAR(50),
    "acctterminatecause" VARCHAR(32),
    "servicetype" VARCHAR(32),
    "framedprotocol" VARCHAR(32),
    "framedipaddress" VARCHAR(45),
    "framedipv6address" VARCHAR(45),
    "framedipv6prefix" VARCHAR(45),
    "framedinterfaceid" VARCHAR(44),
    "delegatedipv6prefix" VARCHAR(45),
    "class" VARCHAR(64),
    CONSTRAINT "radacct_pkey" PRIMARY KEY ("radacctid")
);

CREATE TABLE "radpostauth" (
    "id" BIGSERIAL NOT NULL,
    "username" VARCHAR(64) NOT NULL,
    "pass" VARCHAR(64),
    "reply" VARCHAR(32),
    "calledstationid" VARCHAR(50),
    "callingstationid" VARCHAR(50),
    "authdate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "radpostauth_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "nas_nasname_key" ON "nas"("nasname");
CREATE INDEX "radcheck_username_attribute_idx" ON "radcheck"("username", "attribute");
CREATE INDEX "radreply_username_attribute_idx" ON "radreply"("username", "attribute");
CREATE INDEX "radusergroup_username_idx" ON "radusergroup"("username");
CREATE INDEX "radgroupcheck_groupname_attribute_idx" ON "radgroupcheck"("groupname", "attribute");
CREATE INDEX "radgroupreply_groupname_attribute_idx" ON "radgroupreply"("groupname", "attribute");

CREATE UNIQUE INDEX "radacct_acctuniqueid_key" ON "radacct"("acctuniqueid");
CREATE INDEX "radacct_username_idx" ON "radacct"("username");
CREATE INDEX "radacct_acctsessionid_idx" ON "radacct"("acctsessionid");
CREATE INDEX "radacct_acctstoptime_idx" ON "radacct"("acctstoptime");
CREATE INDEX "radacct_nasipaddress_idx" ON "radacct"("nasipaddress");
CREATE INDEX "radacct_callingstationid_acctstoptime_idx" ON "radacct"("callingstationid", "acctstoptime");
CREATE INDEX "radacct_acctstarttime_idx" ON "radacct"("acctstarttime");

CREATE INDEX "radpostauth_username_idx" ON "radpostauth"("username");
CREATE INDEX "radpostauth_authdate_idx" ON "radpostauth"("authdate");
