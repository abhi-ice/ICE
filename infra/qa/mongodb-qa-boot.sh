#!/bin/sh
# QA database start-up (Atlas Local on Railway).
# Railway gives each deploy a new hostname, and the image names its
# single-node replica set after the hostname. Before starting, rename the
# saved replica set setting to this hostname (MongoDB "rename a replica set").
set -e
mkdir -p /data/db /data/configdb /data/mongot
chown mongod:mongod /data/configdb /data/mongot
H=$(cat /proc/sys/kernel/hostname)
if [ -f /data/db/WiredTiger ]; then
  echo "qa-boot: existing data, checking replica set name for host $H"
  mongod --dbpath /data/db --port 27018 --bind_ip 127.0.0.1 --fork --logpath /tmp/qa-fix.log
  mongosh --quiet --port 27018 --eval "
    const l = db.getSiblingDB('local');
    const c = l.system.replset.findOne();
    if (c && (c._id !== '$H' || c.members[0].host !== '$H:27017')) {
      print('qa-boot: renaming ' + c._id + ' -> $H');
      c._id = '$H'; c.members[0].host = '$H:27017';
      l.system.replset.deleteMany({}); l.system.replset.insertOne(c);
    } else { print('qa-boot: name already matches'); }"
  mongod --dbpath /data/db --shutdown
fi
exec /usr/local/bin/runner server
