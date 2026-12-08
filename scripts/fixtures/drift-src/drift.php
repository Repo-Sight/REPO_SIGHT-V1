<?php
// Drift fixture: exercises most php-* rules so a stale committed binary shows up in CI.
// TODO tighten this

class Gateway
{
    const API_KEY = 'abcdef123456';
    private $password = 'hunter2hunter2';
    private $awsKey = 'AKIAIOSFODNN7EXAMPLE';

    public function run($id, $cmd, $data, $page)
    {
        $row = $this->db->query("SELECT * FROM users WHERE id = " . $id);
        exec("ls " . $cmd);
        eval($data);
        $obj = unserialize($data);
        include $page . '.php';
        echo $_GET['name'];
        $h = md5($id);
        $n = rand(1, 10);
        curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, false);
        chmod($page, 0777);
        $v = @file_get_contents($page);
        try { risky(); } catch (\Exception $e) {}
        // rest of the code remains the same
        return $v;
    }

    public function branches($a, $b, $c, $d, $e, $f, $g, $h, $i, $j, $k)
    {
        if ($a) { return 1; }
        if ($b) { return 2; }
        if ($c) { return 3; }
        if ($d) { return 4; }
        if ($e) { return 5; }
        if ($f) { return 6; }
        if ($g) { return 7; }
        if ($h) { return 8; }
        if ($i) { return 9; }
        if ($j) { return 10; }
        if ($k) { return 11; }
        return 0;
    }
}
