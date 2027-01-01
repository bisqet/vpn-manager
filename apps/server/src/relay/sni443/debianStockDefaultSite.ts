/** Debian nginx package stock `sites-enabled/default` (HTTP-only; HTTPS listens commented). */
export const DEBIAN_STOCK_NGINX_DEFAULT_SITE = `##
# Default server configuration
##
server {
	listen 80 default_server;
	listen [::]:80 default_server;

	# listen 443 ssl default_server;
	# listen [::]:443 ssl default_server;

	root /var/www/html;
	index index.html index.htm index.nginx-debian.html;

	server_name _;

	location / {
		try_files $uri $uri/ =404;
	}
}
`;