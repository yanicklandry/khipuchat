#!/bin/sh
# Test fixture: writes about 1 MB to stdout, then a result line.
i=0
while [ $i -lt 1024 ]; do
  printf '%01024d\n' 0
  i=$((i + 1))
done
echo 'KHIPU_RESULT_SUMMARY=done'
